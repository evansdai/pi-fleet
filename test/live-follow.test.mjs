#!/usr/bin/env node
// live-follow.test.mjs — FleetBrowser live updates, resource pause, terminal
// transition, starting state, and dispose hygiene (AC2/AC5).
//
// Deterministic drivers: append + `_onSessionEvent()`/`scanRoster()` (the
// real fs.watch pipeline also fires, but the debounce+gate serializes it).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, appendFileSync, readFileSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";
import { createPiJiti, fakeTui, fakeTheme, sleep } from "./pi-loader.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const jiti = await createPiJiti();
// Pi standard message components need the global theme initialized.
const { initTheme } = await jiti.import("@earendil-works/pi-coding-agent");
initTheme("dark");
const { FleetBrowser } = await jiti.import(join(here, "..", "fleet-browser.mjs"));

const dir = mkdtempSync(join(tmpdir(), "fleet-live-follow-"));
const runsDir = join(dir, "runs");
const sourceDir = join(runsDir, "pi-subagents");
mkdirSync(sourceDir, { recursive: true });
const sessionFile = join(dir, "session.jsonl");

const startedAt = Date.now() - 60_000;
const record = (over = {}) => ({
  version: 2,
  source: "pi-subagents",
  id: "run-1",
  agent: "worker",
  status: "running",
  startedAt,
  finishedAt: null,
  prompt: "Live follow test",
  sessionFile,
  error: null,
  parentSessionId: "sess-A",
  ...over,
});
const msg = (id, parentId, role, text) =>
  JSON.stringify({ type: "message", id, parentId, timestamp: "2026-01-01T00:00:00.000Z", message: { role, content: [{ type: "text", text }] } }) + "\n";

const waitFor = async (predicate, ms = 3000) => {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (predicate()) return true;
    await sleep(20);
  }
  return predicate();
};

try {
  // --- empty launch -> first matching run appears without reopening Fleet ---
  const emptyRunsDir = join(dir, "empty-runs");
  const emptySourceDir = join(emptyRunsDir, "trellis");
  const emptyBrowser = new FleetBrowser({
    tui: fakeTui(),
    theme: fakeTheme(),
    done: () => {},
    sessionId: "sess-A",
    runsDir: emptyRunsDir,
    cwd: dir,
  });
  try {
    assert.equal(emptyBrowser.roster.length, 0);
    mkdirSync(emptySourceDir, { recursive: true });
    writeFileSync(join(emptySourceDir, "run-first.json"), JSON.stringify(record({ id: "run-first", source: "trellis", sessionFile: null })));
    assert.ok(await waitFor(() => emptyBrowser.selectedId === "run-first"), "Fleet opened before dispatch discovers the first matching run");
    assert.equal(emptyBrowser.detailPhase, "starting");
  } finally {
    emptyBrowser.dispose();
  }

  // --- fresh install: neither runsDir nor its parent exists when /fleet opens ---
  const freshRunsDir = join(dir, "fresh", "deep", "runs");
  const freshBrowser = new FleetBrowser({
    tui: fakeTui(),
    theme: fakeTheme(),
    done: () => {},
    sessionId: "sess-A",
    runsDir: freshRunsDir,
    cwd: dir,
  });
  try {
    assert.equal(freshBrowser.roster.length, 0, "no runs on a true fresh install");
    // The producer creates the whole tree only after /fleet is already open.
    mkdirSync(join(freshRunsDir, "trellis"), { recursive: true });
    writeFileSync(join(freshRunsDir, "trellis", "run-fresh.json"), JSON.stringify(record({ id: "run-fresh", source: "trellis", sessionFile: null })));
    assert.ok(await waitFor(() => freshBrowser.selectedId === "run-fresh"), "fresh install (runsDir + parent absent) discovers the first matching run without reopening");
    assert.equal(freshBrowser.detailPhase, "starting");
  } finally {
    freshBrowser.dispose();
  }

  writeFileSync(join(sourceDir, "run-1.json"), JSON.stringify(record()));
  writeFileSync(sessionFile, msg("e1", null, "user", "first message") + msg("e2", "e1", "assistant", "first reply"));

  const tui = fakeTui();
  let closed = false;
  const browser = new FleetBrowser({
    tui,
    theme: fakeTheme(),
    done: () => { closed = true; },
    sessionId: "sess-A",
    runsDir,
    cwd: dir,
  });
  try {
    // --- initial open ------------------------------------------------------
    assert.ok(await waitFor(() => browser.detailPhase === "open"), "detail opens the running session");
    assert.equal(browser.units.length, 2);
    assert.equal(browser.followAtBottom, true);

    // --- follow at bottom: appended lines appear ---------------------------
    appendFileSync(sessionFile, msg("e3", "e2", "assistant", "live append marker"));
    browser._onSessionEvent();
    assert.ok(await waitFor(() => browser.index?.entryCount === 3), "append is committed");
    assert.equal(browser.pendingUpdates, 0, "following consumes updates");
    const rendered = browser.render(120).join("\n");
    assert.ok(rendered.includes("live append marker"), "new content is rendered at the bottom");

    // --- scrolled away: RESOURCE PAUSE (no session reads) -------------------
    browser.handleInput("\t"); // Tab into the detail pane first
    browser.handleInput("\x1b[A"); // move off the bottom
    assert.equal(browser.followAtBottom, false);
    const bytesBefore = browser.index.bytesRead;
    appendFileSync(sessionFile, msg("e4", "e3", "assistant", "paused append"));
    browser._onSessionEvent();
    await sleep(400); // debounce + max-rate window would have refreshed if following
    assert.equal(browser.index.bytesRead, bytesBefore, "paused follow performs NO session reads");
    assert.ok(browser.pendingUpdates >= 1, "bounded updates-pending state recorded");

    // --- End: drain + resume follow -----------------------------------------
    browser.handleInput("\x1b[F");
    assert.equal(browser.followAtBottom, true);
    assert.ok(await waitFor(() => browser.index.entryCount === 4), "End drains the pending tail");
    assert.equal(browser.index.bytesRead > bytesBefore, true, "drain reads the appended bytes");
    assert.equal(browser.pendingUpdates, 0);
    const rendered2 = browser.render(120).join("\n");
    assert.ok(rendered2.includes("paused append"), "drained content rendered");

    // --- terminal transition: final drain even while paused -----------------
    browser.handleInput("\x1b[A");
    appendFileSync(sessionFile, msg("e5", "e4", "assistant", "final line"));
    writeFileSync(join(sourceDir, "run-1.json"), JSON.stringify(record({ status: "succeeded", finishedAt: Date.now(), sessionFile, error: null })));
    browser.scanRoster(); // detects running -> succeeded
    assert.ok(await waitFor(() => browser.index.entryCount === 5), "terminal transition drains the final tail");
    await sleep(700); // settle drain (second finalDrain) runs and finds nothing new
    assert.equal(browser.detailPhase, "open");
    const rendered3 = browser.render(120).join("\n");
    assert.ok(rendered3.includes("final line"), "final content reachable after terminal transition");

    // --- starting state (running + null sessionFile) ------------------------
    writeFileSync(join(sourceDir, "run-2.json"), JSON.stringify(record({ id: "run-2", prompt: "starting run", sessionFile: null })));
    browser.scanRoster();
    browser.selectRecord("run-2");
    assert.ok(await waitFor(() => browser.detailPhase === "starting"), "running + null sessionFile => starting state");
    const rendered4 = browser.render(120).join("\n");
    assert.ok(rendered4.includes("starting"), "starting state is explicit in the UI");

    // --- starting -> live: producer publishes the transcript path -----------
    // The selected run stays running but gains sessionFile; the detail must
    // transition out of "starting" and open the transcript (R1/AC2/AC5).
    writeFileSync(
      join(sourceDir, "run-2.json"),
      JSON.stringify(record({ id: "run-2", prompt: "starting run", sessionFile: join(dir, "session2.jsonl") })),
    );
    writeFileSync(join(dir, "session2.jsonl"), msg("s1", null, "user", "live after starting") + msg("s2", "s1", "assistant", "second reply"));
    browser.scanRoster();
    assert.ok(await waitFor(() => browser.detailPhase === "open"), "starting run transitions to live when its session path appears");
    const rendered5 = browser.render(120).join("\n");
    assert.ok(rendered5.includes("live after starting"), "the newly-published transcript renders");

    // --- identity change: explicit visible rebuild (reset diagnostics) ------
    // Replacing the session file (new inode) must show a visible rebuild
    // notice — the rebuild itself must not clear the diagnostic (check #3).
    const replacedFile = join(dir, "replacement.jsonl");
    writeFileSync(replacedFile, msg("r1", null, "user", "replacement content"));
    renameSync(replacedFile, join(dir, "session2.jsonl"));
    browser._onSessionEvent();
    assert.ok(
      await waitFor(() => (browser.indexNotice ?? "").includes("replaced or moved")),
      "reset reason stays visible (not cleared by the rebuild)",
    );
    assert.ok(await waitFor(() => browser.units[0]?.entry?.message?.content?.[0]?.text === "replacement content"), "replacement with new ids rebuilds the detail units");
    const rendered6 = browser.render(120).join("\n");
    assert.ok(rendered6.includes("replaced or moved"), "rebuild notice rendered");

    // Same ids are legal in a replacement file; reset must still discard stale
    // unit objects rather than treating the path as an unchanged prefix.
    writeFileSync(replacedFile, msg("r1", null, "user", "same id, fresh content"));
    renameSync(replacedFile, join(dir, "session2.jsonl"));
    browser._onSessionEvent();
    assert.ok(await waitFor(() => browser.units[0]?.entry?.message?.content?.[0]?.text === "same id, fresh content"), "same-id replacement rebuilds units");

    // --- session scoping (R3): a run from another session is not listed -----
    writeFileSync(join(sourceDir, "run-b.json"), JSON.stringify(record({ id: "run-b", parentSessionId: "sess-B", prompt: "other session run", sessionFile: join(dir, "other.jsonl") })));
    browser.scanRoster();
    const listed = browser.roster.filter((e) => e.id === "run-b");
    assert.equal(listed.length, 0, "other-session run never listed");
  } finally {
    browser.dispose();
  }

  // --- dispose hygiene ------------------------------------------------------
  assert.equal(browser.disposed, true);
  assert.equal(browser.index, null, "session index disposed (fd closed)");
  assert.equal(browser.renderer.cache.size, 0, "render caches dropped");
  assert.equal(browser._watchers.length, 0, "roster watchers closed");
  assert.equal(browser._sessionWatcher, null, "session watcher closed");
  assert.equal(closed, false, "component not closed by dispose alone");
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log("PASS: live follow, resource pause, End drain, terminal transition, starting state, session scope");
