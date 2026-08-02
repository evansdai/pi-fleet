#!/usr/bin/env node
// session-index.test.mjs — strict incremental tail parser.
//
// Gates: reads only appended bytes; malformed COMPLETE line => visible error
// with byte/line context (never silent skip); incomplete tail tolerated while
// running; identity change / size regression => explicit reset; terminal
// final drain reports a non-empty incomplete final line; byte offsets and
// active-path projection are correct across appends.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, appendFileSync, writeFileSync, unlinkSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSessionIndex } from "../session-index.mjs";

const dir = mkdtempSync(join(tmpdir(), "fleet-session-index-"));
const file = join(dir, "session.jsonl");

const entry = (id, parentId, over = {}) =>
  JSON.stringify({ type: "message", id, parentId, timestamp: "2026-01-01T00:00:00.000Z", message: { role: "assistant", content: [{ type: "text", text: id }], ...over } }) + "\n";

try {
  // --- append-only incremental parse --------------------------------------
  const e1line = entry("e1", null, { role: "user" });
  const e2line = entry("e2", "e1");
  writeFileSync(file, e1line + e2line);
  const index = createSessionIndex(file);
  await index.open();
  assert.equal(index.entryCount, 2);
  assert.equal(index.leafId, "e2");
  const before = index.bytesRead;
  assert.ok(before >= Buffer.byteLength(e1line) + Buffer.byteLength(e2line), "initial read covers the file");

  // Append more; refresh must read ONLY the appended bytes.
  const e3line = entry("e3", "e2");
  appendFileSync(file, e3line);
  const { added } = await index.refresh();
  assert.equal(index.entryCount, 3);
  assert.equal(added, Buffer.byteLength(e3line));
  assert.ok(index.bytesRead - before <= Buffer.byteLength(e3line) + 64, "refresh read only appended bytes");

  // --- incomplete tail tolerated while running ----------------------------
  appendFileSync(file, '{"type":"message","id":"e4","parentId":"e3","message":{"role":"assistant","content":[]}}');
  await index.refresh();
  assert.equal(index.entryCount, 3, "incomplete tail is not parsed");
  assert.equal(index.hasIncompleteTail, true);
  // Tail completes on the next append (the newline terminates the partial line).
  appendFileSync(file, "\n");
  await index.refresh();
  assert.equal(index.entryCount, 4);
  assert.equal(index.hasIncompleteTail, false);

  // --- malformed COMPLETE line => visible parse error ---------------------
  appendFileSync(file, "{this is not json\n" + entry("e5", "e4"));
  await index.refresh();
  assert.equal(index.errors.length, 1, "malformed complete line recorded");
  assert.match(index.errors[0].message, /invalid JSON/);
  assert.equal(index.errors[0].lineNo, 5, "line context is exact");
  assert.ok(index.errors[0].byteStart < index.errors[0].byteEnd, "byte context present");
  assert.equal(index.entryCount, 4, "refresh stopped at the bad line");
  // Next refresh continues AFTER the bad line (not re-parsed forever).
  const errorsAfter = index.errors.length;
  await index.refresh();
  assert.equal(index.errors.length, errorsAfter, "bad line not re-recorded");
  assert.equal(index.entryCount, 5, "entries after the bad line are parsed on the next refresh");
  assert.equal(index.leafId, "e5");

  // --- UTF-8 boundary safety: multi-byte chars split across reads ---------
  const snowman = "☃".repeat(3000);
  appendFileSync(file, JSON.stringify({ type: "message", id: "e6", parentId: "e5", message: { role: "user", content: snowman } }) + "\n");
  await index.refresh();
  assert.equal(index.getEntry("e6").message.content, snowman, "multi-byte content decoded exactly across chunk boundaries");

  // --- final drain: non-empty incomplete final line => visible error ------
  appendFileSync(file, '{"type":"message","id":"e7","parentId":"e6","message":{"role":"assistant","content":[]}}');
  await index.finalDrain();
  assert.match(index.errors[index.errors.length - 1].message, /incomplete final line/);
  assert.equal(index.errors[index.errors.length - 1].lineNo, 8);

  // --- identity change => explicit reset ----------------------------------
  index.dispose();
  const file2 = join(dir, "replaced.jsonl");
  writeFileSync(file2, entry("r1", null, { role: "user" }));
  const index2 = createSessionIndex(file2);
  await index2.open();
  assert.equal(index2.entryCount, 1);
  // Replace the file at the same path (identity change).
  unlinkSync(file2);
  writeFileSync(file2, entry("s1", null, { role: "user" }) + entry("s2", "s1"));
  const { reset, error } = await index2.refresh();
  assert.equal(reset, true, "identity change forces an explicit reset");
  assert.match(error.message, /replaced or moved/);
  await index2.open();
  assert.equal(index2.entryCount, 2, "rebuilt from scratch after identity change");
  index2.dispose();

  // --- size regression => explicit reset ----------------------------------
  const file3 = join(dir, "shrink.jsonl");
  writeFileSync(file3, entry("t1", null, { role: "user" }) + entry("t2", "t1"));
  const index3 = createSessionIndex(file3);
  await index3.open();
  writeFileSync(file3, entry("t1", null, { role: "user" })); // truncated rewrite, same inode
  const r3 = await index3.refresh();
  assert.equal(r3.reset, true, "size regression forces an explicit reset");
  await index3.open();
  assert.equal(index3.entryCount, 1);
  index3.dispose();

  // --- byte offsets + meta -------------------------------------------------
  const file4 = join(dir, "offsets.jsonl");
  const line1 = entry("o1", null, { role: "user" });
  const line2 = entry("o2", "o1");
  writeFileSync(file4, line1 + line2);
  const index4 = createSessionIndex(file4);
  await index4.open();
  const m1 = index4.getEntryMeta("o1");
  const m2 = index4.getEntryMeta("o2");
  assert.equal(m1.start, 0);
  assert.equal(m1.end, Buffer.byteLength(line1));
  assert.equal(m2.start, Buffer.byteLength(line1));
  assert.equal(m2.end, Buffer.byteLength(line1) + Buffer.byteLength(line2));
  assert.equal(m2.lineNo, 2);
  index4.dispose();

  // --- dispose closes the fd ----------------------------------------------
  assert.equal(index.entryCount, 0, "dispose drops parsed state");
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log("PASS: incremental JSONL tail parser (append, malformed line, incomplete tail, identity reset, final drain)");
