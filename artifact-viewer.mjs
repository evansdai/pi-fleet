// artifact-viewer.mjs — paged viewer for `fullOutputPath` artifacts.
//
// Memory and first-page latency depend on the viewport, not the artifact:
//   - byte-range reads with a single decoded-segment cache (bounded);
//   - lazy newline-offset indexing as navigation advances;
//   - UTF-8-boundary-safe decode: every segment starts at a line boundary or
//     at a previously consumed byte offset, and a fresh StringDecoder is
//     exact for a segment that ends at a known line end; segments that end
//     mid-line are bounded and continue on the next call;
//   - one pathological long line is served in bounded segments as navigation
//     advances — never read whole;
//   - missing / unreadable / replaced / truncated artifacts surface as
//     visible errors — never a silent fallback.
//
// Pure node module (no pi imports): runs under plain node --test.

import { open, stat } from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";
import { identityFromStat } from "./session-index.mjs";

export const SEGMENT_BYTES = 32 * 1024;
export const INDEX_CHUNK = 256 * 1024;
const ANSI_RE = /\u001b\[[0-9;]*[A-Za-z]/g;

export function stripAnsi(text) {
  return text.replace(ANSI_RE, "");
}

/** Wrap plain text to `width` chars (ANSI already stripped). */
export function wrapPlain(text, width) {
  const lines = [];
  if (width <= 1) return [text];
  for (const raw of text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n")) {
    for (let i = 0; i < raw.length; i += width) lines.push(raw.slice(i, i + width));
  }
  return lines;
}

const nextTick = () => new Promise((resolve) => setImmediate(resolve));

export class ArtifactViewer {
  constructor(path, options = {}) {
    this.path = path;
    this.chunkBytes = options.chunkBytes ?? INDEX_CHUNK;
    this.segmentBytes = options.segmentBytes ?? SEGMENT_BYTES;
    this.fd = null;
    this.size = 0;
    this.identity = undefined;
    this.lineStarts = [0]; // byte offset of each line start (line 0 = offset 0)
    this.indexedThrough = 0; // bytes through which lineStarts is complete
    this.bytesRead = 0; // observable for tests/gates
    this.error = null; // { message } — visible state
    this.disposed = false;
    // Display position: source line + byte offset within it (long-line paging).
    this.pos = { lineIndex: 0, byteOffsetInLine: 0 };
    // Decoded segment cache: decoded text at exactly `pos`, un-consumed.
    this.seg = null; // { lineIndex, byteOffsetInLine, rest }
    // Persistent decoder: a multibyte char split across segment reads must
    // not be cut — write() buffers trailing bytes until the next segment.
    this.decoder = new StringDecoder("utf8");
    this.decodeOffset = 0; // next unread byte; may lead pos while decoder buffers a split code point
  }

  async open() {
    if (this.disposed) throw new Error("artifact viewer disposed");
    this.decoder = new StringDecoder("utf8");
    this.decodeOffset = 0;
    try {
      const s = await stat(this.path);
      this.size = s.size;
      this.identity = identityFromStat(s);
      this.fd = await open(this.path, "r");
      this.error = null;
    } catch (error) {
      this.error = { message: `artifact unavailable: ${error.message}` };
      throw error;
    }
  }

  /** Restat: detect replacement/truncation since open. Sets a visible error
   *  and returns false when the artifact is no longer safe to read. */
  async restat() {
    try {
      const s = await stat(this.path);
      const identity = identityFromStat(s);
      if (this.identity && !(identity.dev === this.identity.dev && identity.ino === this.identity.ino)) {
        this.error = { message: "artifact was replaced since it was opened" };
        return false;
      }
      if (s.size < this.indexedThrough) {
        this.error = { message: "artifact was truncated since it was opened" };
        return false;
      }
      this.size = s.size;
      return true;
    } catch (error) {
      this.error = { message: `artifact disappeared: ${error.message}` };
      return false;
    }
  }

  /** Index newline offsets forward through `byteOffset` (bounded chunks). */
  async ensureIndexedThrough(byteOffset) {
    const target = Math.min(byteOffset, this.size);
    while (this.indexedThrough < target) {
      const length = Math.min(this.chunkBytes, target - this.indexedThrough);
      const buf = Buffer.allocUnsafe(length);
      const { bytesRead } = await this.fd.read(buf, 0, length, this.indexedThrough);
      if (bytesRead === 0) break;
      this.bytesRead += bytesRead;
      for (let i = 0; i < bytesRead; i++) {
        if (buf[i] === 0x0a) this.lineStarts.push(this.indexedThrough + i + 1);
      }
      this.indexedThrough += bytesRead;
      if (this.indexedThrough < target) await nextTick();
    }
  }

  /** Total line count (indexes the whole file — used by "end" jump; large
   *  files cost one bounded-chunk scan). */
  async totalLines() {
    if (!(await this.restat())) return null;
    await this.ensureIndexedThrough(this.size);
    let count = this.lineStarts.length;
    if (this.size > 0) {
      const tail = Buffer.allocUnsafe(1);
      await this.fd.read(tail, 0, 1, this.size - 1);
      if (tail[0] === 0x0a) count -= 1; // trailing newline opens no new line
    }
    return count;
  }

  /** Byte offset where line `lineIndex` ends (the \n, or size for the last). */
  nextLineBoundary(lineIndex) {
    if (lineIndex + 1 < this.lineStarts.length) return this.lineStarts[lineIndex + 1] - 1;
    return this.size;
  }

  /** True only when the index has covered the file AND the position is past
   *  the final byte. A not-yet-indexed tail is never reported as end. */
  atEndOfFile() {
    if (this.indexedThrough < this.size) return false;
    if (this.pos.lineIndex >= this.lineStarts.length - 1) {
      const lineStart = this.lineStarts[this.pos.lineIndex] ?? this.size;
      return this.pos.byteOffsetInLine >= this.nextLineBoundary(this.pos.lineIndex) - lineStart;
    }
    return false;
  }

  /** Advance the source position to the next line (indexing a bounded
   *  lookahead so line boundaries stay known). */
  async advanceLine() {
    this.pos.lineIndex += 1;
    this.pos.byteOffsetInLine = 0;
    this.seg = null;
    if (this.pos.lineIndex >= this.lineStarts.length - 1) {
      await this.ensureIndexedThrough(Math.min(this.size, this.indexedThrough + this.chunkBytes));
    }
  }

  /** Read the next bounded segment at the current position into `seg`. */
  async fillSegment() {
    if (this.pos.lineIndex >= this.lineStarts.length - 1) {
      await this.ensureIndexedThrough(Math.min(this.size, this.indexedThrough + this.chunkBytes));
    }
    if (this.pos.lineIndex >= this.lineStarts.length && this.indexedThrough >= this.size) return; // EOF
    const lineStart = this.lineStarts[this.pos.lineIndex] ?? this.size;
    const lineEnd = this.nextLineBoundary(this.pos.lineIndex);
    const position = Math.max(lineStart + this.pos.byteOffsetInLine, this.decodeOffset);
    const readLen = Math.min(this.segmentBytes, lineEnd - position);
    if (readLen <= 0) return;
    const buf = Buffer.allocUnsafe(readLen);
    const { bytesRead } = await this.fd.read(buf, 0, readLen, position);
    if (bytesRead === 0) return;
    this.bytesRead += bytesRead;
    this.decodeOffset = position + bytesRead;
    const text = this.decoder.write(buf.subarray(0, bytesRead)).replace(/\u0000/g, "").replace(/\r/g, "");
    this.seg = { lineIndex: this.pos.lineIndex, byteOffsetInLine: this.pos.byteOffsetInLine, rest: text };
  }

  /** One wrapped row from the decoded segment: `{ row, consumedChars }` or
   *  null when the segment is exhausted. Exact wrapping: a newline ends the
   *  row early; otherwise the row is `width` chars (wrapping is display-own,
   *  the source line stays reachable in segments). */
  static nextRow(text, width) {
    if (text.length === 0) return null;
    const nl = text.indexOf("\n");
    if (nl === -1) return { row: text.slice(0, width), consumedChars: Math.min(width, text.length) };
    if (nl < width) return { row: text.slice(0, nl), consumedChars: nl + 1 };
    return { row: text.slice(0, width), consumedChars: width };
  }

  /**
   * Read up to `maxRows` display rows starting at the current position.
   * Returns { rows, atEnd, rowStarts }. Rows are decoded, ANSI-stripped,
   * ≤ `width` chars; rowStarts[i] is the exact source position where row i
   * began (for precise backward navigation). A source line longer than
   * SEGMENT_BYTES is served in segments — the next call continues the same
   * line exactly where this one stopped.
   */
  async rowsFrom(maxRows, width) {
    if (!(await this.restat())) return { rows: [this.error.message], atEnd: true, error: true, rowStarts: [] };
    const rows = [];
    const rowStarts = [];
    const wrapW = Math.max(1, width);
    while (rows.length < maxRows) {
      if (this.atEndOfFile()) break;
      if (!this.seg || this.seg.lineIndex !== this.pos.lineIndex || this.seg.byteOffsetInLine !== this.pos.byteOffsetInLine) {
        await this.fillSegment();
        if (!this.seg || this.seg.lineIndex !== this.pos.lineIndex || this.seg.byteOffsetInLine !== this.pos.byteOffsetInLine) {
          if (this.atEndOfFile()) break;
          continue; // not-yet-indexed line: loop re-checks
        }
      }
      const next = ArtifactViewer.nextRow(this.seg.rest, wrapW);
      if (!next) {
        this.seg = null;
        const lineStart = this.lineStarts[this.pos.lineIndex] ?? this.size;
        const lineEnd = this.nextLineBoundary(this.pos.lineIndex);
        if (this.pos.byteOffsetInLine >= lineEnd - lineStart) await this.advanceLine();
        continue;
      }
      rowStarts.push({ lineIndex: this.pos.lineIndex, byteOffsetInLine: this.pos.byteOffsetInLine });
      const row = stripAnsi(next.row);
      rows.push(row);
      const consumedText = this.seg.rest.slice(0, next.consumedChars);
      this.seg.rest = this.seg.rest.slice(next.consumedChars);
      this.pos.byteOffsetInLine += Buffer.byteLength(consumedText, "utf8");
      this.seg.byteOffsetInLine = this.pos.byteOffsetInLine;
      if (this.seg.rest.length === 0) {
        this.seg = null;
        const lineStart = this.lineStarts[this.pos.lineIndex] ?? this.size;
        const lineEnd = this.nextLineBoundary(this.pos.lineIndex);
        if (this.pos.byteOffsetInLine >= lineEnd - lineStart) await this.advanceLine();
      }
    }
    return { rows, atEnd: this.atEndOfFile(), rowStarts };
  }

  /** Jump to an exact source position (row-level backward navigation). */
  async seekTo({ lineIndex, byteOffsetInLine }) {
    if (!(await this.restat())) return false;
    if (lineIndex < 0 || lineIndex >= this.lineStarts.length) return false;
    this.pos = { lineIndex, byteOffsetInLine: byteOffsetInLine ?? 0 };
    this.seg = null;
    this.decoder = new StringDecoder("utf8");
    this.decodeOffset = (this.lineStarts[lineIndex] ?? this.size) + this.pos.byteOffsetInLine;
    return true;
  }

  /** Jump to a line (used by End/Home). Returns false when out of range. */
  async seekLine(lineIndex) {
    if (!(await this.restat())) return false;
    await this.ensureIndexedThrough(Math.min(this.size, (this.lineStarts[lineIndex] ?? this.size) + this.chunkBytes));
    if (lineIndex < 0 || lineIndex >= this.lineStarts.length) return false;
    this.pos = { lineIndex, byteOffsetInLine: 0 };
    this.seg = null;
    this.decoder = new StringDecoder("utf8");
    this.decodeOffset = this.lineStarts[lineIndex] ?? this.size;
    return true;
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    if (this.fd) {
      this.fd.close().catch(() => {});
      this.fd = null;
    }
    this.lineStarts = [0];
    this.seg = null;
  }
}
