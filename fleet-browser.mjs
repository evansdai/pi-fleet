// fleet-browser.mjs — the in-process `/fleet` inspector component.
//
// A full-screen, non-overlay `ctx.ui.custom()` component (design: avoids the
// overlay compositor / herdr BCE defect; replaces the editor area while open).
// Two panes: roster (top, session-scoped v2 records) + detail (bottom,
// formatted active-branch transcript), plus a paged artifact modal.
//
// Resource contracts from research/resource-use-optimization.md:
//   - fixed-height render(): chrome + roster viewport + detail viewport only;
//   - per-display-unit lazy rendering via UnitRenderer (byte-bounded LRU);
//   - separate invalidation domains: roster records / parsed session+index /
//     per-unit render / width+theme / local expansion;
//   - watcher pipeline: trailing debounce + max refresh rate + in-flight
//     gate + one `requestRender()` after committed state;
//   - follow-at-bottom; scrolled away = RESOURCE PAUSE (no session reads);
//     `End` drains and resumes; `r` forces; record-status observation
//     continues while paused; terminal transition does one final tail drain;
//   - dispose() stops every watcher/timer and closes every fd.

import { matchesKey } from "@earendil-works/pi-tui";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { spawn } from "node:child_process";
import { existsSync, readdirSync, watch } from "node:fs";
import { dirname, join } from "node:path";
import { createSessionIndex } from "./session-index.mjs";
import { buildDisplayUnits, fullOutputPathOf } from "./display-units.mjs";
import { UnitRenderer } from "./unit-renderer.mjs";
import { ArtifactViewer } from "./artifact-viewer.mjs";
import { scanFleetRecords } from "./fleet-record-v2.mjs";
import { statusGlyph } from "./fleet-glyphs.mjs";

export const ROSTER_MAX_ROWS = 6;
export const TRAILING_DEBOUNCE_MS = 120;
export const MAX_REFRESH_RATE_MS = 250;
export const TERMINAL_SETTLE_MS = 500;
export const PROMPT_LABEL_CAP = 120; // roster label cap, not transcript truncation

export const SGR_MOUSE_ENABLE = "\x1b[?1002h\x1b[?1006h"; // button-event + SGR coordinates
export const SGR_MOUSE_DISABLE = "\x1b[?1006l\x1b[?1002l\x1b[?1000l";
export const MOUSE_WHEEL_LINES = 3; // transcript lines per wheel notch (matches powerline)

/**
 * Parse only complete SGR mouse packets. A chunk that is not entirely
 * contiguous SGR packets (e.g. a partial packet or mixed keyboard input)
 * returns null and is left to the keyboard paths. Wheel press packets (`M`)
 * carry the scroll; release packets (`m`) and other buttons are consumed but
 * do nothing (clicks are out of scope).
 */
export function parseSgrMousePackets(data) {
  const packets = [];
  let offset = 0;
  for (const match of data.matchAll(/\x1b\[<(\d+);(\d+);(\d+)[Mm]/g)) {
    if (match.index !== offset) return null;
    offset = match.index + match[0].length;
    packets.push({ code: Number(match[1]), col: Number(match[2]), row: Number(match[3]), final: match[0].at(-1) });
  }
  return packets.length > 0 && offset === data.length ? packets : null;
}

const nextTick = () => new Promise((resolve) => setImmediate(resolve));

export function relativeAge(ts) {
  if (!ts) return "?";
  const s = (Date.now() - ts) / 1000;
  if (s < 0) return "now";
  if (s < 60) return `${Math.floor(s)}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

export class FleetBrowser {
  constructor({ tui, theme, done, sessionId, runsDir, cwd, getToolDefinition, editorCommand }) {
    this.tui = tui;
    this.theme = theme;
    this.done = done;
    this.sessionId = sessionId;
    this.runsDir = runsDir;
    this.cwd = cwd ?? process.cwd();
    this.editorCommand = editorCommand ?? null;
    this.editingArtifact = false;
    this.closed = false;
    this.disposed = false;
    this.themeRevision = 0;
    this.focus = "roster"; // roster | detail | modal
    this.hint = ""; // transient footer hint (e.g. "no artifact at anchor")

    // Roster domain
    this.roster = []; // classified scan entries (v2 matching + invalid)
    this.selectedId = null;
    this.rosterRefreshing = false;
    this.rosterDirty = false;
    this.rosterTimer = null;
    this.lastRosterRefresh = 0;
    this._watchers = [];
    this._watchedRosterDirs = new Set();
    this._sessionWatcher = null;
    this._sessionWatcherTarget = null; // "file" | "dir"
    this._watchedSessionPath = null;

    // Detail domain
    this.index = null;
    this.units = [];
    this.anchor = null; // { unitIndex, lineWithinUnit }
    this.followAtBottom = true;
    this.pendingUpdates = 0;
    this.detailPhase = "idle"; // idle | starting | opening | open | error
    this.detailError = null;
    this.indexNotice = null;
    this.opening = null; // { bytesRead, size } progress
    this.expandedUnits = new Map();
    this.abort = new AbortController();
    this.gen = 0; // stale async work cannot commit

    // Session refresh pipeline
    this.refreshTimer = null;
    this.settleTimer = null;
    this.refreshing = false;
    this.sessionDirty = false;
    this.lastSessionRefresh = 0;

    // Modal (artifact) domain
    this.modal = null; // { viewer, rows, error, atEnd, rowStarts, hist, gen }

    this.renderer = new UnitRenderer({ tui, theme, cwd: this.cwd, getToolDefinition });

    void this.init();
    this._enableMouseReporting();
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Lifecycle
  // ─────────────────────────────────────────────────────────────────────────

  async init() {
    const all = this.scanRoster();
    this._armRosterWatchers(all);
    if (this.roster.length === 0) {
      this.detailPhase = "error";
      this.detailError = "No subagent runs found for this session yet.";
    } else {
      this.selectedId = this.roster[0].id;
    }
    this._requestRender();
    if (this.selectedId) this.selectRecord(this.selectedId);
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.closed = true;
    this._disableMouseReporting();
    this.abort.abort();
    this.gen += 1;
    this._clearTimer(this.refreshTimer);
    this._clearTimer(this.settleTimer);
    this._clearTimer(this.rosterTimer);
    for (const watcher of this._watchers) {
      try {
        watcher.close();
      } catch {
        /* already closed */
      }
    }
    this._watchers = [];
    this._watchedRosterDirs.clear();
    this._closeSessionWatcher();
    this.index?.dispose();
    this.index = null;
    this.renderer.dispose();
    this.modal?.viewer?.dispose();
    this.modal = null;
  }

  invalidate() {
    // Theme domain: render products only. Parsed/index state survives.
    this.themeRevision += 1;
    this.renderer.invalidateAll();
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Input
  // ─────────────────────────────────────────────────────────────────────────

  handleInput(data) {
    if (this.closed || this.disposed) return;
    this.hint = "";

    if (this._handleMouse(data)) return;

    if (this.modal) {
      this._handleModalInput(data);
      return;
    }

    if (matchesKey(data, "q") || matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
      this.closed = true;
      this.done();
      return;
    }
    if (matchesKey(data, "tab")) {
      this.focus = this.focus === "roster" ? "detail" : "roster";
      this._requestRender();
      return;
    }
    if (matchesKey(data, "r")) {
      this.forceRefresh();
      return;
    }
    if (matchesKey(data, "end")) {
      this.followAtBottom = true;
      this.focus = "detail";
      this._jumpToEnd();
      return;
    }
    if (this.focus === "roster") {
      if (matchesKey(data, "up") || matchesKey(data, "k")) this._moveSelection(-1);
      else if (matchesKey(data, "down") || matchesKey(data, "j")) this._moveSelection(1);
      return;
    }
    // Detail focus
    if (matchesKey(data, "up")) this._scrollBy(-1);
    else if (matchesKey(data, "down")) this._scrollBy(1);
    else if (matchesKey(data, "pageUp") || matchesKey(data, "shift+up")) this._scrollBy(-this._detailHeight());
    else if (matchesKey(data, "pageDown") || matchesKey(data, "shift+down")) this._scrollBy(this._detailHeight());
    else if (matchesKey(data, "enter") || matchesKey(data, "e")) this._toggleExpansion();
    else if (matchesKey(data, "o")) this._openArtifact();
  }

  _handleModalInput(data) {
    if (matchesKey(data, "ctrl+g")) {
      void this._editArtifact();
      return;
    }
    if (matchesKey(data, "q") || matchesKey(data, "escape") || matchesKey(data, "o")) {
      this.modal.viewer.dispose();
      this.modal = null;
      this.focus = "detail";
      this._requestRender();
      return;
    }
    if (matchesKey(data, "up") || matchesKey(data, "k")) void this._modalScroll(-1);
    else if (matchesKey(data, "down") || matchesKey(data, "j")) void this._modalScroll(1);
    else if (matchesKey(data, "pageUp") || matchesKey(data, "shift+up")) void this._modalScroll(-this._detailHeight());
    else if (matchesKey(data, "pageDown") || matchesKey(data, "shift+down")) void this._modalScroll(this._detailHeight());
    else if (matchesKey(data, "end")) void this._modalEnd();
    else if (matchesKey(data, "home")) void this._modalHome();
  }

  /** SGR wheel routing: modal first, otherwise the focused pane. Wheel-up
   *  maps to negative movement, wheel-down to positive, exactly like the
   *  up/down keys. Returns true when the chunk was mouse input (consumed). */
  _handleMouse(data) {
    const packets = parseSgrMousePackets(data);
    if (!packets) return false;
    let delta = 0;
    for (const packet of packets) {
      if (packet.final !== "M") continue;
      const button = packet.code & ~(4 | 8 | 16 | 32); // strip shift/alt/ctrl/super
      if (button === 64) delta -= MOUSE_WHEEL_LINES; // wheel up
      else if (button === 65) delta += MOUSE_WHEEL_LINES; // wheel down
    }
    if (delta !== 0) {
      if (this.modal) void this._modalScroll(delta);
      else if (this.focus === "roster") this._moveSelection(delta / MOUSE_WHEEL_LINES);
      else this._scrollBy(delta);
    }
    return true;
  }

  _enableMouseReporting() {
    try {
      this.tui?.terminal?.write?.(SGR_MOUSE_ENABLE);
    } catch {
      /* terminal may be gone during teardown */
    }
  }

  _disableMouseReporting() {
    try {
      this.tui?.terminal?.write?.(SGR_MOUSE_DISABLE);
    } catch {
      /* terminal may be gone during teardown */
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Roster
  // ─────────────────────────────────────────────────────────────────────────

  scanRoster() {
    const all = scanFleetRecords(this.runsDir);
    const previous = new Map(this.roster.map((r) => [r.id, r]));
    const roster = [];
    for (const entry of all) {
      if (entry.kind === "invalid") {
        roster.push(entry); // malformed records are visible, never masked
        continue;
      }
      if (entry.kind !== "v2") continue; // v1/legacy: excluded by design (AC7)
      if (entry.record.parentSessionId !== this.sessionId) continue; // session scope (R3/AC1)
      roster.push(entry);
    }
    this.roster = roster;
    // Terminal-transition detection for the selected record.
    const previousSelected = previous.get(this.selectedId);
    const currentSelected = roster.find((r) => r.id === this.selectedId);
    if (
      previousSelected?.kind === "v2" && currentSelected?.kind === "v2" &&
      previousSelected.record.status === "running" && currentSelected.record.status !== "running"
    ) {
      this._onTerminalTransition(currentSelected.record);
    } else if (
      // Starting -> live: the selected run was in the starting state (running
      // with sessionFile null) and its producer published the transcript path.
      previousSelected?.kind === "v2" && currentSelected?.kind === "v2" &&
      previousSelected.record.status === "running" &&
      previousSelected.record.sessionFile == null &&
      currentSelected.record.sessionFile != null
    ) {
      void this.openDetail(currentSelected);
    }
    if (this.selectedId && !currentSelected) {
      this.selectedId = null;
    }
    return all;
  }

  _armRosterWatchers(entries) {
    const onEvent = () => this._scheduleRosterRefresh();
    let sourceDirs = [];
    try {
      sourceDirs = readdirSync(this.runsDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
        .map((entry) => join(this.runsDir, entry.name));
    } catch {
      /* runs dir may not exist yet */
    }
    const dirs = new Set([this.runsDir, ...sourceDirs, ...entries.map((r) => join(this.runsDir, r.source))]);
    // True fresh install: neither runsDir nor its parent exists yet. Watch the
    // nearest existing ancestor instead — every refresh re-arms and walks the
    // watch point down as the producer creates the tree, so a run spawned
    // after /fleet opens is still discovered without reopening.
    let ancestor = this.runsDir;
    while (!existsSync(ancestor)) {
      const parent = dirname(ancestor);
      if (parent === ancestor) break; // filesystem root — nothing further to watch
      ancestor = parent;
    }
    dirs.add(ancestor);
    for (const dir of dirs) {
      if (this._watchedRosterDirs.has(dir)) continue;
      try {
        this._watchers.push(watch(dir, onEvent));
        this._watchedRosterDirs.add(dir);
      } catch {
        /* missing or unreadable directory — a parent watcher may reveal it later */
      }
    }
  }

  _scheduleRosterRefresh() {
    if (this.disposed) return;
    const run = () => {
      if (this.rosterRefreshing) {
        this.rosterDirty = true;
        return;
      }
      this.rosterRefreshing = true;
      this.lastRosterRefresh = Date.now();
      const all = this.scanRoster();
      this._armRosterWatchers(all);
      if (!this.selectedId && this.roster.length > 0) this.selectRecord(this.roster[0].id);
      this.rosterRefreshing = false;
      if (this.rosterDirty) {
        this.rosterDirty = false;
        this._scheduleRosterRefresh();
      }
      this._requestRender();
    };
    this._clearTimer(this.rosterTimer);
    const wait = Math.max(0, this.lastRosterRefresh + MAX_REFRESH_RATE_MS - Date.now());
    this.rosterTimer = setTimeout(run, TRAILING_DEBOUNCE_MS + wait);
  }

  _moveSelection(delta) {
    if (this.roster.length === 0) return;
    const idx = this.roster.findIndex((r) => r.id === this.selectedId);
    const next = Math.max(0, Math.min(this.roster.length - 1, (idx < 0 ? -delta : idx) + delta));
    const record = this.roster[next];
    if (record.id !== this.selectedId) this.selectRecord(record.id);
    else this._requestRender();
  }

  selectRecord(id) {
    this.selectedId = id;
    this.gen += 1; // stale async work cannot commit
    this.abort.abort();
    this.abort = new AbortController();
    this.index?.dispose();
    this.index = null;
    this.units = [];
    this.anchor = null;
    this.followAtBottom = true;
    this.pendingUpdates = 0;
    this.expandedUnits.clear();
    this.modal?.viewer?.dispose();
    this.modal = null;
    this._closeSessionWatcher();
    this._clearTimer(this.refreshTimer);
    this._clearTimer(this.settleTimer);
    const entry = this.roster.find((r) => r.id === id);
    void this.openDetail(entry);
  }

  async openDetail(entry) {
    const gen = this.gen;
    if (!entry || entry.kind !== "v2") {
      this.detailPhase = "error";
      this.detailError = entry?.kind === "invalid" ? `record error: ${entry.errors.join("; ")}` : "This run record is not scoped to the invoking session (v1/legacy records are excluded).";
      this._requestRender();
      return;
    }
    const record = entry.record;
    if (!record.sessionFile) {
      if (record.status === "running") {
        this.detailPhase = "starting";
      } else {
        this.detailPhase = "error";
        this.detailError = record.error || "Run ended before a session file was created.";
      }
      this._requestRender();
      return;
    }
    const path = record.sessionFile;
    this._armSessionWatcher(path);
    const progress = (p) => {
      if (this.disposed || gen !== this.gen) return;
      this.opening = p;
      this._requestRender();
    };
    this.opening = { bytesRead: 0, size: 0 };
    this._committedPathIds = [];
    this.detailPhase = "opening";
    this._requestRender();
    const index = createSessionIndex(path, { signal: this.abort.signal, onProgress: progress });
    try {
      await index.open();
      if (gen !== this.gen) {
        index.dispose();
        return;
      }
      if (record.status !== "running") {
        // Terminal: final drain (incomplete final line becomes visible).
        await index.finalDrain();
        if (gen !== this.gen) {
          index.dispose();
          return;
        }
      }
      this.index = index;
      this.opening = null;
      this._commitIndex();
      this.detailPhase = "open";
    } catch (error) {
      index.dispose();
      this.opening = null;
      if (error.name === "AbortError" || gen !== this.gen) return;
      if (error.code === "ENOENT" && record.status === "running") {
        this.detailPhase = "starting"; // file not created yet — starting state
      } else {
        this.detailPhase = "error";
        this.detailError = `session file unreadable: ${error.message}`;
      }
    }
    this._requestRender();
  }

  _commitIndex() {
    const ids = this.index.activePathIds;
    const prevIds = this._committedPathIds ?? [];
    const prefixMatches =
      ids.length >= prevIds.length && prevIds.every((id, i) => ids[i] === id);
    if (prevIds.length > 0 && prefixMatches && ids.length === prevIds.length) {
      // Duplicate watcher/stat refresh: the append-only projection is unchanged.
      // Reset paths clear _committedPathIds before arriving here.
    } else if (prevIds.length === 0 || !prefixMatches) {
      // First open, branch repoint, or reset: full rebuild. (Rare: appends
      // only extend the leaf; a repoint is a fresh projection.)
      this._committedPathIds = ids.slice();
      this.units = buildDisplayUnits(this.index.projectActiveBranch());
    } else {
      // Incremental tail (resource design: an append must not rebuild
      // immutable historical units — O(new tail), not O(transcript)).
      let tailEntries = ids.length - prevIds.length;
      let cut = this.units.length;
      const last = this.units[this.units.length - 1];
      if (last?.kind === "toolRound" && last.results.length === 0) {
        // The appended tail completes the open round: rebuild from its
        // assistant entry so the pairing stays inside one unit list.
        cut -= 1;
        tailEntries += 1;
      }
      const suffix = buildDisplayUnits(this.index.projectActiveBranch(ids.length - tailEntries));
      this.units = cut === 0 ? suffix : [...this.units.slice(0, cut), ...suffix];
      this._committedPathIds = ids.slice();
    }
    this._jumpToEnd();
  }

  _jumpToEnd() {
    if (this.units.length === 0) {
      this.anchor = null;
      return;
    }
    this.anchor = { unitIndex: this.units.length - 1, lineWithinUnit: Number.MAX_SAFE_INTEGER };
    this.followAtBottom = true;
    if (this.pendingUpdates > 0 || this.sessionDirty) this._scheduleSessionRefresh(true);
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Session watcher + refresh pipeline (debounce + rate + in-flight gate)
  // ─────────────────────────────────────────────────────────────────────────

  _armSessionWatcher(path) {
    this._watchedSessionPath = path;
    this._reconcileSessionWatcher();
  }

  _reconcileSessionWatcher() {
    this._closeSessionWatcher();
    if (!this._watchedSessionPath || this.disposed) return;
    const file = this._watchedSessionPath;
    const target = existsSync(file) ? "file" : "dir";
    try {
      if (target === "file") {
        this._sessionWatcher = watch(file, () => this._onSessionEvent());
      } else {
        this._sessionWatcher = watch(dirname(file), () => this._onSessionEvent());
      }
      this._sessionWatcherTarget = target;
    } catch {
      this._sessionWatcher = null;
    }
  }

  _onSessionEvent() {
    if (this.disposed || this.closed) return;
    this._reconcileSessionWatcher(); // file created/removed -> re-arm precisely
    if (!this.followAtBottom) {
      // RESOURCE PAUSE: bounded pending state, no reads, no renders.
      this.pendingUpdates = Math.min(9999, this.pendingUpdates + 1);
      return;
    }
    this._scheduleSessionRefresh(false);
  }

  _scheduleSessionRefresh(immediate) {
    if (this.disposed || !this.index) return;
    const run = async () => {
      if (this.refreshing) {
        this.sessionDirty = true;
        return;
      }
      this.refreshing = true;
      this.lastSessionRefresh = Date.now();
      await this._refreshSessionTail(); // handles its own errors
      this.refreshing = false;
      if (this.sessionDirty) {
        this.sessionDirty = false;
        if (!this.disposed) this._scheduleSessionRefresh(true);
      }
      this._requestRender();
    };
    this._clearTimer(this.refreshTimer);
    const wait = immediate ? 0 : TRAILING_DEBOUNCE_MS + Math.max(0, this.lastSessionRefresh + MAX_REFRESH_RATE_MS - Date.now());
    this.refreshTimer = setTimeout(() => void run(), wait);
  }

  async _refreshSessionTail() {
    const gen = this.gen;
    try {
      const result = await this.index.refresh();
      if (this.disposed || gen !== this.gen) return;
      if (result.reset) {
        // Explicit rebuild (identity change / truncation): keep the reason
        // visible — index.open() performs its own silent reset, so the error
        // must be captured here first (check: reset diagnostics lost).
        this.indexNotice = result.error?.message ?? "session file changed — rebuilt from scratch";
        this._committedPathIds = [];
        await this.index.open();
        if (this.disposed || gen !== this.gen) return;
        this.detailPhase = "open";
      } else {
        this.indexNotice = null;
      }
      this.pendingUpdates = 0;
      this._commitIndex();
    } catch (error) {
      if (error.name === "AbortError" || this.disposed || gen !== this.gen) return;
      this.detailPhase = "error";
      this.detailError = `session read failed: ${error.message}`;
    }
  }

  _onTerminalTransition(record) {
    // Final drain of the session tail (may race the last append: drain now,
    // then settle-check once more). Failures surface visibly.
    const drain = () => {
      if (this.disposed || !this.index) return;
      const gen = this.gen;
      void (async () => {
        try {
          await this.index.finalDrain();
        } catch (error) {
          if (!this.disposed && gen === this.gen) {
            this.detailPhase = "error";
            this.detailError = `final read failed: ${error.message}`;
          }
          return;
        }
        if (this.disposed || gen !== this.gen) return;
        this.pendingUpdates = 0;
        this._commitIndex();
        this._requestRender();
      })();
    };
    drain();
    this._clearTimer(this.settleTimer);
    this.settleTimer = setTimeout(drain, TERMINAL_SETTLE_MS);
  }

  forceRefresh() {
    this.scanRoster();
    this.pendingUpdates = 0;
    if (this.index) this._scheduleSessionRefresh(true);
    this._requestRender();
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Detail scrolling / expansion
  // ─────────────────────────────────────────────────────────────────────────

  _lineCount(unitIndex) {
    if (unitIndex < 0 || unitIndex >= this.units.length) return 0;
    const unit = this.units[unitIndex];
    const expanded = this.expandedUnits.has(unit.id) ? this.expandedUnits.get(unit.id) : unit.expanded;
    const lines = this.renderer.renderUnit(unit, this._innerWidth(), { expanded, themeRevision: this.themeRevision });
    return Math.max(1, lines.length);
  }

  _unitLines(unitIndex) {
    if (unitIndex < 0 || unitIndex >= this.units.length) return [];
    const unit = this.units[unitIndex];
    const expanded = this.expandedUnits.has(unit.id) ? this.expandedUnits.get(unit.id) : unit.expanded;
    const lines = this.renderer.renderUnit(unit, this._innerWidth(), { expanded, themeRevision: this.themeRevision });
    return lines.length > 0 ? lines : [""];
  }

  _scrollBy(delta) {
    if (!this.anchor || this.units.length === 0) return;
    if (delta > 0 && this.followAtBottom) return; // already at the end
    if (this.followAtBottom) this.anchor = this._resolveAnchor(); // leave follow from the real last line
    this.followAtBottom = false;
    let { unitIndex, lineWithinUnit } = this.anchor;
    const move = (step) => {
      if (step > 0) {
        const lines = this._lineCount(unitIndex);
        if (lineWithinUnit + 1 < lines) {
          lineWithinUnit += 1;
          return true;
        }
        if (unitIndex + 1 < this.units.length) {
          unitIndex += 1;
          lineWithinUnit = 0;
          return true;
        }
        return false; // end of transcript
      }
      if (lineWithinUnit > 0) {
        lineWithinUnit -= 1;
        return true;
      }
      if (unitIndex - 1 >= 0) {
        unitIndex -= 1;
        lineWithinUnit = this._lineCount(unitIndex) - 1;
        return true;
      }
      return false; // top of transcript
    };
    const steps = Math.max(1, Math.abs(delta));
    let moved = false;
    for (let i = 0; i < steps; i++) {
      if (!move(Math.sign(delta))) {
        if (delta > 0) this.followAtBottom = true;
        break;
      }
      moved = true;
    }
    if (moved) {
      this.anchor = { unitIndex, lineWithinUnit };
      this._requestRender();
    }
  }

  _toggleExpansion() {
    if (!this.anchor || this.units.length === 0) return;
    const unit = this.units[this.anchor.unitIndex];
    const current = this.expandedUnits.has(unit.id) ? this.expandedUnits.get(unit.id) : unit.expanded;
    this.expandedUnits.set(unit.id, !current); // local expansion: one unit only
    // Clamp the anchor inside the (possibly much taller) unit.
    this.anchor.lineWithinUnit = Math.min(this.anchor.lineWithinUnit, Math.max(0, this._lineCount(this.anchor.unitIndex) - 1));
    this._requestRender();
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Artifact modal
  // ─────────────────────────────────────────────────────────────────────────

  _openArtifact() {
    if (!this.anchor || this.units.length === 0) return;
    const unit = this.units[this.anchor.unitIndex];
    let path;
    if (unit.kind === "toolRound") {
      for (const result of unit.results) {
        path = fullOutputPathOf(result.entry.message);
        if (path) break;
      }
    } else {
      path = fullOutputPathOf(unit.entry.message ?? unit.entry);
    }
    if (!path) {
      this.hint = "no artifact at anchor (o = open full output)";
      this._requestRender();
      return;
    }
    this.focus = "modal";
    this.modal = { viewer: new ArtifactViewer(path), rows: [], error: null, atEnd: false, hist: [], gen: 0 };
    void this._modalFill();
  }

  async _modalFill() {
    const modal = this.modal;
    if (!modal) return;
    const gen = ++modal.gen;
    const height = this._detailHeight();
    try {
      if (!modal.viewer.fd && !modal.viewer.error) await modal.viewer.open();
      const result = await modal.viewer.rowsFrom(Math.max(4, height), this._innerWidth());
      if (!this.modal || modal.gen !== gen) return;
      if (result.error) {
        modal.error = result.rows[0] ?? "artifact unavailable";
        modal.rows = [];
        modal.pageRows = 0;
      } else {
        modal.rows = result.rows;
        modal.pageRows = result.rows.length;
        modal.atEnd = result.atEnd;
        // History ring of exact row-start positions for backward navigation.
        modal.hist.push(...result.rowStarts);
        if (modal.hist.length > 2048) modal.hist.splice(0, modal.hist.length - 2048);
      }
    } catch (error) {
      if (!this.modal || modal.gen !== gen) return;
      modal.error = `artifact unavailable: ${error.message}`;
      modal.rows = [];
      modal.pageRows = 0;
    }
    this._requestRender();
  }

  _modalScroll(delta) {
    const modal = this.modal;
    if (!modal) return;
    if (delta < 0) {
      const back = Math.abs(delta);
      const pageRows = modal.pageRows ?? modal.rows.length;
      // Row-start ring: the current page occupies the last `pageRows` entries;
      // the target row is `back` rows before the current page's first row.
      const idx = modal.hist.length - pageRows - back;
      if (idx >= 0) {
        const target = modal.hist[idx];
        modal.hist.length = idx + 1;
        void modal.viewer.seekTo(target).then((ok) => {
          if (ok) void this._modalFill();
        });
        return;
      }
      // Beyond history: jump by source lines (approximate for wrapped rows).
      modal.hist.length = 0;
      const line = Math.max(0, modal.viewer.pos.lineIndex - back);
      void modal.viewer.seekLine(line).then((ok) => {
        if (ok) void this._modalFill();
      });
      return;
    }
    void this._modalFill();
  }

  /** Ctrl+G in the artifact modal: open the real `fullOutputPath` in the
   *  external editor (Pi handoff contract: stop TUI, spawn with inherited
   *  stdio, await exit, always restart TUI + force redraw). Spawn failures and
   *  non-zero exits stay visible as modal errors; success recreates the paged
   *  viewer from a fresh identity/size state so atomic-save rewrites read
   *  cleanly. */
  async _editArtifact() {
    if (this.editingArtifact) return;
    const modal = this.modal;
    const path = modal.viewer.path;
    const editor = (this.editorCommand ?? "").trim();
    if (!editor) {
      modal.error = "no external editor configured (set settings.json externalEditor, $VISUAL, or $EDITOR)";
      this._requestRender();
      return;
    }
    if (!existsSync(path)) {
      modal.error = "artifact unavailable: file does not exist (cannot edit)";
      this._requestRender();
      return;
    }
    const [command, ...args] = editor.split(" ").filter(Boolean);
    this.editingArtifact = true;
    let outcome;
    try {
      this._disableMouseReporting();
      this.tui.stop();
      outcome = await new Promise((resolve) => {
        const child = spawn(command, [...args, path], { stdio: "inherit", shell: process.platform === "win32" });
        child.once("error", (error) => resolve({ error }));
        child.once("close", (code) => resolve({ code }));
      });
    } catch (error) {
      outcome = { error };
    } finally {
      try {
        this.tui.start();
        // tui.start() resets terminal modes; restore Fleet's mode only while
        // Fleet still owns the terminal (dispose may run while the editor is open).
        if (!this.disposed) this._enableMouseReporting();
      } catch (error) {
        outcome = { error: new Error(`TUI restart failed: ${error.message}`) };
      }
      this.editingArtifact = false;
    }
    this._requestRender(true);
    if (this.disposed || !this.modal) return;
    if (outcome.error) {
      this.modal.error = `editor failed to launch: ${outcome.error.message}`;
    } else if (outcome.code !== 0) {
      this.modal.error = `editor exited with code ${outcome.code ?? "signal"}`;
    } else {
      // Fresh viewer: the editor may have atomic-saved a replacement inode.
      this.modal.viewer.dispose();
      this.modal = { viewer: new ArtifactViewer(path), rows: [], error: null, atEnd: false, hist: [], gen: 0 };
      void this._modalFill();
    }
    this._requestRender();
  }

  _modalEnd() {
    const modal = this.modal;
    if (!modal) return;
    modal.hist.length = 0;
    void modal.viewer.totalLines().then((total) => {
      if (total === null) return;
      void modal.viewer.seekLine(Math.max(0, total - 1)).then((ok) => {
        if (ok) void this._modalFill();
      });
    });
  }

  _modalHome() {
    const modal = this.modal;
    if (!modal) return;
    modal.hist.length = 0;
    void modal.viewer.seekLine(0).then((ok) => {
      if (ok) void this._modalFill();
    });
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Render (fixed height: chrome + roster viewport + detail viewport)
  // ─────────────────────────────────────────────────────────────────────────

  _terminalRows() {
    return Math.max(10, this.tui.terminal?.rows ?? 24);
  }

  _innerWidth() {
    return Math.max(10, this.tui.terminal?.columns ?? 80);
  }

  _detailHeight() {
    const rosterHeight = Math.min(this.roster.length, ROSTER_MAX_ROWS);
    return Math.max(3, this._terminalRows() - 4 - rosterHeight);
  }

  render(width) {
    const th = this.theme;
    const W = Math.max(10, width);
    const lines = [];
    const row = (content) => truncateToWidth(content, W);

    // Header
    const headerText = `${th.fg("accent", th.bold(" Fleet "))}${th.fg("borderMuted", "·")} this session`;
    const headerCount = this.roster.length > 0 ? `${this.roster.length} run${this.roster.length === 1 ? "" : "s"}` : "no runs";
    lines.push(row(`${headerText} ${th.fg("dim", `(${headerCount})`)}`));

    // Roster viewport
    const rosterHeight = Math.min(this.roster.length, ROSTER_MAX_ROWS);
    if (rosterHeight === 0) {
      lines.push(row(th.fg("dim", "  No subagent runs for this session yet — spawn a subagent, then /fleet again.")));
    } else {
      for (let i = 0; i < rosterHeight; i++) {
        const entry = this.roster[i];
        const selected = entry.id === this.selectedId;
        const base = this._rosterRow(entry, W - 4);
        const text = selected
          ? th.bg("selectedBg", th.fg("text", ` ${base} `))
          : ` ${base} `;
        lines.push(row(text));
      }
    }
    lines.push(row(th.fg("borderMuted", `${"─".repeat(W)}`)));

    // Detail / modal viewport
    if (this.modal) {
      lines.push(...this._renderModal(W));
    } else {
      lines.push(...this._renderDetail(W));
    }

    // Footer
    lines.push(row(this._footer(W)));
    return lines.slice(0, Math.max(10, this._terminalRows()));
  }

  _rosterRow(entry, width) {
    const th = this.theme;
    if (entry.kind === "invalid") {
      const err = entry.errors?.[0] ?? "invalid record";
      return th.fg("error", `✗ ${entry.source}/${entry.id} — ${err}`);
    }
    const record = entry.record;
    const glyph = statusGlyph(record.status);
    const glyphColor = record.status === "running" ? "warning" : record.status === "succeeded" ? "success" : record.status === "failed" ? "error" : "muted";
    const starting = record.status === "running" && !record.sessionFile ? th.fg("dim", " (starting)") : "";
    const prompt = String(record.prompt ?? "").replace(/\u001b\[[0-9;]*m/g, "").replace(/\n/g, " ").slice(0, PROMPT_LABEL_CAP);
    return `${th.fg("dim", `${entry.source} |`)} ${th.fg(glyphColor, glyph)} ${th.fg("accent", record.agent ?? "?")} ${th.fg("dim", relativeAge(record.startedAt))}${starting} ${prompt}`;
  }

  _renderDetail(width) {
    const th = this.theme;
    const lines = [];
    const record = this.roster.find((r) => r.id === this.selectedId);
    const selected = record?.kind === "v2" ? record.record : record;
    if (selected && selected.sessionFile) {
      const status = selected.status === "running" ? th.fg("warning", "running") : th.fg(selected.status === "succeeded" ? "success" : "error", selected.status);
      lines.push(truncateToWidth(th.fg("dim", `${selected.agent ?? "?"} · `) + status + th.fg("dim", ` · ${String(selected.prompt ?? "").slice(0, PROMPT_LABEL_CAP)}`) + th.fg("dim", " · storage: persisted bytes only"), width));
    }
    switch (this.detailPhase) {
      case "idle":
      case "starting":
        lines.push(truncateToWidth(th.fg("warning", " ● run starting — no session file yet (waiting for the child's first persisted message)"), width));
        break;
      case "error":
        lines.push(truncateToWidth(th.fg("error", ` ✗ ${this.detailError ?? "unknown error"}`), width));
        break;
      case "opening":
        lines.push(truncateToWidth(th.fg("dim", ` indexing session… ${this.opening?.bytesRead ?? 0} bytes read${this.opening?.size ? ` / ${this.opening.size}` : ""}`), width));
        break;
      case "open": {
        if (this.indexNotice) {
          lines.push(truncateToWidth(th.fg("warning", ` \u26a0 ${this.indexNotice}`), width));
        }
        for (const error of this.index?.errors ?? []) {
          lines.push(truncateToWidth(th.fg("error", ` ✗ parse error at line ${error.lineNo} (bytes ${error.byteStart}–${error.byteEnd}): ${error.message}`), width));
          lines.push(truncateToWidth(th.fg("dim", `   ${error.preview.replace(/\n/g, " ")}`), width));
        }
        if (this.units.length === 0) {
          lines.push(truncateToWidth(th.fg("dim", " no messages on the active branch yet"), width));
          break;
        }
        const viewport = this._detailViewport(this._detailHeight() - lines.length);
        for (const line of viewport) lines.push(truncateToWidth(line, width));
        break;
      }
    }
    return lines;
  }

  /** Lazy per-unit viewport fill around the scroll anchor. Renders only the
   *  units needed to fill the viewport (cached by the UnitRenderer LRU). */
  _detailViewport(height) {
    const th = this.theme;
    if (height <= 0) return [];
    if (!this.anchor || this.units.length === 0) return [];
    const W = this._innerWidth();

    if (this.followAtBottom) {
      // Anchor at the END of the last unit; fill backward, anchor at bottom.
      const anchor = this._resolveAnchor();
      const stack = []; // rows in reverse display order
      let unitIndex = anchor.unitIndex;
      let lineWithinUnit = anchor.lineWithinUnit;
      let guard = 0;
      while (stack.length < height && guard++ < this.units.length * 2 + height + 4) {
        if (unitIndex < 0) break;
        const unitLines = this._unitLines(unitIndex);
        const from = Math.min(lineWithinUnit, Math.max(0, unitLines.length - 1));
        for (let i = from; i >= 0 && stack.length < height; i--) stack.push(unitLines[i]);
        unitIndex -= 1;
        lineWithinUnit = Number.MAX_SAFE_INTEGER;
      }
      const visible = stack.reverse().slice(-height);
      while (visible.length < height) visible.unshift(" ");
      return visible;
    }

    // Scrolled: anchor line at the TOP of the viewport, fill forward.
    const anchor = this._resolveAnchor();
    const visible = [];
    let unitIndex = anchor.unitIndex;
    let lineWithinUnit = anchor.lineWithinUnit;
    let guard = 0;
    while (visible.length < height && guard++ < this.units.length + height + 4) {
      if (unitIndex >= this.units.length) break;
      const unitLines = this._unitLines(unitIndex);
      for (let i = lineWithinUnit; i < unitLines.length && visible.length < height; i++) visible.push(unitLines[i]);
      unitIndex += 1;
      lineWithinUnit = 0;
    }
    while (visible.length < height) visible.push(" ");
    return visible;
  }

  _resolveAnchor() {
    const unitIndex = Math.max(0, Math.min(this.anchor.unitIndex, this.units.length - 1));
    const lines = this._unitLines(unitIndex);
    return { unitIndex, lineWithinUnit: Math.min(this.anchor.lineWithinUnit, Math.max(0, lines.length - 1)) };
  }

  _renderModal(width) {
    const th = this.theme;
    const modal = this.modal;
    const lines = [];
    lines.push(truncateToWidth(th.fg("accent", th.bold(" artifact ")) + th.fg("dim", modal.viewer.path) + (modal.error ? th.fg("error", " — ERROR") : ""), width));
    if (modal.error) {
      lines.push(truncateToWidth(th.fg("error", ` ✗ ${modal.error}`), width));
      lines.push(truncateToWidth(th.fg("dim", "   (press q/Esc to close; o re-opens)"), width));
      return lines;
    }
    if (modal.rows.length === 0) {
      lines.push(truncateToWidth(th.fg("dim", " reading…"), width));
      return lines;
    }
    const height = this._detailHeight() - lines.length;
    for (let i = 0; i < height; i++) {
      lines.push(truncateToWidth(modal.rows[i] ?? (modal.atEnd ? "" : "…"), width));
    }
    return lines;
  }

  _footer(width) {
    const th = this.theme;
    let help;
    if (this.modal) {
      help = "↑↓/PgUp/PgDn/wheel scroll · End/Home jump · Ctrl+G edit · q/Esc close";
    } else {
      help = this.focus === "roster"
        ? "↑↓/j/k/wheel select · Tab detail · q close"
        : "PgUp/PgDn/wheel scroll · End follow · e expand · o artifact · r refresh · Tab roster · q close";
    }
    let status = "";
    if (this.modal) status = "artifact";
    else if (this.followAtBottom) status = "following";
    else if (this.pendingUpdates > 0) status = `paused · ${this.pendingUpdates} update${this.pendingUpdates === 1 ? "" : "s"} pending · End resumes`;
    else status = "paused";
    if (this.hint) status = this.hint;
    const left = th.fg("dim", help);
    const right = th.fg(status === "paused" ? "warning" : "dim", status);
    const gap = Math.max(1, width - visibleWidth(left) - visibleWidth(right));
    return left + " ".repeat(gap) + right;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Helpers
  // ─────────────────────────────────────────────────────────────────────────

  _requestRender(force = false) {
    if (this.disposed || this.closed) return;
    try {
      this.tui.requestRender(force);
    } catch {
      /* tui may be gone during teardown */
    }
  }

  _clearTimer(timer) {
    if (timer) clearTimeout(timer);
  }

  _closeSessionWatcher() {
    if (this._sessionWatcher) {
      try {
        this._sessionWatcher.close();
      } catch {
        /* already closed */
      }
      this._sessionWatcher = null;
    }
  }
}
