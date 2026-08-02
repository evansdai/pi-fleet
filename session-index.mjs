// session-index.mjs — strict incremental tail parser for pi session JSONL.
//
// Resource contract (research/resource-use-optimization.md §"Incremental
// parser contract"):
//   - reads ONLY appended bytes; committedOffset = byte after the last
//     consumed newline-terminated record;
//   - UTF-8-safe line buffering: a complete line is decoded only once its
//     terminating newline has been seen, so byte offsets stay authoritative;
//   - a malformed COMPLETE line becomes a visible parse error with
//     byte/line context — never a silent skip;
//   - file identity change or size < committedOffset => explicit reset;
//   - terminal final drain reports a non-empty incomplete final line;
//   - reads are async bounded-chunk (yield between chunks), cancellable via
//     AbortSignal; commits are generation-tagged so stale async work cannot
//     install stale state.
//
// Pure node module (no pi imports): runs under plain node --test.

import { open, stat } from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";

export const INDEX_CHUNK_BYTES = 256 * 1024;

const nextTick = () => new Promise((resolve) => setImmediate(resolve));

/** File identity from a stat: {dev,ino} when available, else {size,ctimeMs}. */
export function identityFromStat(s) {
  if (s.dev !== undefined && s.ino !== undefined && s.ino !== 0) {
    return { dev: s.dev, ino: s.ino };
  }
  return { size: s.size, ctimeMs: s.ctimeMs };
}

export async function fileIdentity(path) {
  return identityFromStat(await stat(path));
}

export function identitiesEqual(a, b) {
  return a !== undefined && b !== undefined && a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.ctimeMs === b.ctimeMs;
}

/**
 * Create a session index for one JSONL file. Async methods are cancellable
 * via `options.signal` (abort => thrown error with `name === "AbortError"`).
 */
export function createSessionIndex(path, options = {}) {
  const { chunkBytes = INDEX_CHUNK_BYTES, signal } = options;
  const state = {
    path,
    identity: undefined,
    committedOffset: 0, // byte after last consumed \n
    pendingBytes: Buffer.alloc(0), // raw bytes of the incomplete final line
    decoder: new StringDecoder("utf8"), // only ever fed COMPLETE line bytes
    entriesById: new Map(),
    entryMeta: new Map(), // id -> {start, end, lineNo, size}
    leafId: null,
    session: null,
    errors: [], // {lineNo, byteStart, byteEnd, preview, message} — visible
    lineCount: 0, // all consumed newline-terminated lines (1-based lineNo source)
    hasIncompleteTail: false,
    activePathIds: [], // root→leaf ids, updated incrementally per commit
    generation: 0,
    bytesRead: 0, // observable for tests/gates
    disposed: false,
  };
  let fd = null;

  function checkAbort() {
    if (signal?.aborted) {
      const error = new Error("aborted");
      error.name = "AbortError";
      throw error;
    }
  }

  async function openFd() {
    if (!fd) fd = await open(state.path, "r");
  }

  function closeFd() {
    if (fd) {
      fd.close().catch(() => {});
      fd = null;
    }
  }

  /** Consume complete newline-terminated lines from `buf` (whose first byte
   *  sits at file offset `bufStart`). Stops at the first malformed complete
   *  line, recording a visible error. Advances committedOffset. */
  function consumeLines(buf, bufStart) {
    let consumed = 0;
    while (true) {
      const nl = buf.indexOf(0x0a, consumed);
      if (nl === -1) break;
      const lineStart = consumed; // index in buf
      consumed = nl + 1;
      state.lineCount += 1;
      const lineNo = state.lineCount;
      const lineBytes = buf.subarray(lineStart, nl);
      if (lineBytes.length === 0) continue; // blank line: not an entry, not an error
      const byteStart = bufStart + lineStart;
      const byteEnd = bufStart + consumed;
      const text = state.decoder.write(lineBytes);
      let entry;
      try {
        entry = JSON.parse(text);
      } catch (error) {
        state.committedOffset = byteEnd;
        recordError({ lineNo, byteStart, byteEnd, text, message: `invalid JSON: ${error.message}` });
        return consumed;
      }
      if (!entry || typeof entry !== "object" || typeof entry.id !== "string" || entry.id === "") {
        state.committedOffset = byteEnd;
        recordError({ lineNo, byteStart, byteEnd, text, message: "entry has no non-empty string id" });
        return consumed;
      }
      state.entriesById.set(entry.id, entry);
      state.entryMeta.set(entry.id, { start: byteStart, end: byteEnd, lineNo, size: byteEnd - byteStart - 1 });
      if (entry.type === "session") state.session = entry;
      // Tree placement: a linkable entry (string parentId, or a root
      // non-session entry) becomes the current leaf candidate.
      if (typeof entry.parentId === "string" || (entry.parentId === null && entry.type !== "session")) {
        state.leafId = entry.id;
      }
    }
    state.committedOffset = bufStart + consumed;
    return consumed;
  }

  function recordError({ lineNo, byteStart, byteEnd, text, message }) {
    state.errors.push({
      lineNo,
      byteStart,
      byteEnd,
      preview: text.length > 200 ? text.slice(0, 200) + "…" : text,
      message,
    });
  }

  /**
   * Read [committedOffset, size) in bounded chunks, committing complete
   * lines. Stops at the first malformed complete line (visible error) or on
   * abort. Returns bytes consumed. `onProgress` (optional) fires after each
   * chunk with { bytesRead, size }.
   */
  async function readFrom(size, onProgress) {
    if (size <= state.committedOffset) return 0;
    await openFd();
    const startOffset = state.committedOffset;
    // Resume past any retained incomplete line (pendingBytes starts exactly
    // at committedOffset; it is prepended to the next chunk below).
    let offset = startOffset + state.pendingBytes.length;
    const errorsBefore = state.errors.length;
    while (offset < size) {
      checkAbort();
      const length = Math.min(chunkBytes, size - offset);
      const buf = Buffer.allocUnsafe(length);
      const { bytesRead } = await fd.read(buf, 0, length, offset);
      if (bytesRead === 0) break;
      state.bytesRead += bytesRead;
      const chunk = state.pendingBytes.length > 0
        ? Buffer.concat([state.pendingBytes, buf.subarray(0, bytesRead)])
        : buf.subarray(0, bytesRead);
      const chunkStart = offset - state.pendingBytes.length;
      state.pendingBytes = Buffer.alloc(0);
      const consumed = consumeLines(chunk, chunkStart);
      if (state.errors.length > errorsBefore) break; // stop this refresh at the first bad line; the remainder is re-read from committedOffset on the next refresh
      // Retain the incomplete final line (bytes after the last newline) so
      // the next chunk/append prepends it instead of re-reading it, and
      // advance the read offset past it (the infinite re-read fix).
      const remainder = chunk.subarray(consumed);
      state.pendingBytes = Buffer.from(remainder);
      offset = state.committedOffset + state.pendingBytes.length;
      onProgress?.({
        bytesRead: state.bytesRead,
        size,
        entries: state.entriesById.size,
      });
      if (offset < size) await nextTick();
    }
    state.hasIncompleteTail = state.pendingBytes.length > 0;
    updateActivePath();
    return state.committedOffset - startOffset;
  }

  /** Recompute the active path incrementally: walk the new leaf's ancestry
   *  only until an already-active id is hit (amortized O(new entries) per
   *  append; a branch repoint falls back to a full walk). */
  function updateActivePath() {
    const newSuffix = [];
    let id = state.leafId;
    let guard = 0;
    while (id && guard++ < 1_000_000) {
      const entry = state.entriesById.get(id);
      if (!entry) break;
      const known = state.activePathIds.indexOf(id);
      if (known !== -1) {
        newSuffix.reverse();
        state.activePathIds = state.activePathIds.slice(0, known + 1).concat(newSuffix);
        return;
      }
      newSuffix.push(id);
      id = typeof entry.parentId === "string" ? entry.parentId : null;
    }
    newSuffix.reverse();
    state.activePathIds = newSuffix;
  }

  return {
    get path() {
      return state.path;
    },
    get bytesRead() {
      return state.bytesRead;
    },
    get committedOffset() {
      return state.committedOffset;
    },
    get identity() {
      return state.identity;
    },
    get errors() {
      return state.errors;
    },
    get hasIncompleteTail() {
      return state.hasIncompleteTail;
    },
    get leafId() {
      return state.leafId;
    },
    get activePathIds() {
      return state.activePathIds;
    },
    get generation() {
      return state.generation;
    },
    get entryCount() {
      return state.entriesById.size;
    },
    get session() {
      return state.session;
    },
    entries() {
      return state.entriesById;
    },
    entryMeta() {
      return state.entryMeta;
    },
    getEntry(id) {
      return state.entriesById.get(id);
    },
    getEntryMeta(id) {
      return state.entryMeta.get(id);
    },

    /** Initial bounded-chunk load. Resets any prior state first. */
    async open() {
      checkAbort();
      await this.reset(undefined, { silent: true });
      const s = await stat(state.path);
      state.identity = identityFromStat(s);
      await readFrom(s.size, options.onProgress);
      state.generation += 1;
      return { total: state.committedOffset, size: s.size };
    },

    /**
     * Consume appended bytes since the last commit. On file identity change
     * or size regression the index resets and returns `{ reset: true, error }`
     * — the caller surfaces it visibly and re-opens.
     */
    async refresh() {
      checkAbort();
      const s = await stat(state.path);
      const identity = identityFromStat(s);
      if (!identitiesEqual(identity, state.identity)) {
        await this.reset("session file replaced or moved (identity changed) — rebuilt from scratch");
        return { reset: true, error: state.errors[state.errors.length - 1] ?? null };
      }
      if (s.size < state.committedOffset) {
        await this.reset(`session file shrank (${s.size} < ${state.committedOffset} committed) — rebuilt from scratch`);
        return { reset: true, error: state.errors[state.errors.length - 1] ?? null };
      }
      const added = await readFrom(s.size);
      state.generation += 1;
      return { added, size: s.size };
    },

    /** Explicit reset/rebuild. `reason` becomes a visible index error. */
    async reset(reason, { silent = false } = {}) {
      state.entriesById.clear();
      state.entryMeta.clear();
      state.errors.length = 0;
      state.pendingBytes = Buffer.alloc(0);
      state.decoder = new StringDecoder("utf8");
      state.committedOffset = 0;
      state.leafId = null;
      state.session = null;
      state.lineCount = 0;
      state.hasIncompleteTail = false;
      state.activePathIds = [];
      state.identity = undefined;
      closeFd();
      state.generation += 1;
      if (reason && !silent) {
        recordError({ lineNo: 0, byteStart: 0, byteEnd: 0, text: "", message: reason });
      }
    },

    /** Final drain for a terminal record: consume the remainder, then report
     *  a non-empty incomplete final line as a visible error. */
    async finalDrain() {
      const s = await stat(state.path);
      await readFrom(s.size);
      state.generation += 1;
      if (state.pendingBytes.length > 0) {
        const text = state.pendingBytes.toString("utf8");
        recordError({
          lineNo: state.lineCount + 1,
          byteStart: state.committedOffset,
          byteEnd: state.committedOffset + state.pendingBytes.length,
          text,
          message: "incomplete final line in terminal session file",
        });
      }
    },

    /**
     * Active-branch projection: entries root→leaf from the cached active
     * path (all stored entries; retainedTail dedup belongs to the display
     * layer). O(path length) to materialize, amortized O(new entries) to
     * update per append.
     */
    projectActiveBranch(fromIndex = 0) {
      const entries = [];
      for (let i = fromIndex; i < state.activePathIds.length; i++) {
        const pid = state.activePathIds[i];
        entries.push({ entry: state.entriesById.get(pid), meta: state.entryMeta.get(pid) });
      }
      return entries;
    },

    /** Close the fd and drop references. Safe to call multiple times. */
    dispose() {
      if (state.disposed) return;
      state.disposed = true;
      closeFd();
      state.entriesById.clear();
      state.entryMeta.clear();
      state.pendingBytes = Buffer.alloc(0);
    },
  };
}
