#!/usr/bin/env node
// artifact-viewer.test.mjs — paged artifact viewer (AC3).
//
// Real artifact renders fully via paging; deleted artifact => visible error
// (never silent); giant artifact: first page memory/latency bounded by the
// viewport, not the file size; long single lines are served in bounded
// segments; replacement/truncation detected visibly.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, appendFileSync, renameSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ArtifactViewer, INDEX_CHUNK } from "../artifact-viewer.mjs";

const dir = mkdtempSync(join(tmpdir(), "fleet-artifact-"));
const file = join(dir, "artifact.log");

try {
  // --- real artifact: full reachability via paging --------------------------
  const lines = [];
  for (let i = 0; i < 500; i++) lines.push(`line ${i}: ${"x".repeat(40)}`);
  writeFileSync(file, lines.join("\n") + "\n");
  const viewer = new ArtifactViewer(file);
  await viewer.open();

  let rows = [];
  let total = "";
  let guard = 0;
  while (rows.length > 0 || guard === 0) {
    const page = await viewer.rowsFrom(50, 60);
    rows = page.rows;
    total += page.rows.join("\n");
    if (page.atEnd || page.rows.length === 0) break;
    if (++guard > 100) break;
  }
  assert.ok(total.includes("line 0:"), "first page contains the start");
  assert.ok(total.includes("line 499:"), "paging reaches the end");
  assert.ok(total.includes("line 250:"), "middle reachable");
  // Bound: one index pass + one segment pass (~2× file size) — never a
  // whole-file buffer, never O(n²) re-reads per page.
  assert.ok(
    viewer.bytesRead <= Buffer.byteLength(lines.join("\n") + "\n") * 2 + 1024,
    `paged reads bounded by 2x file size (read ${viewer.bytesRead} bytes)`,
  );

  // --- backward navigation is exact via rowStarts ---------------------------
  const v2 = new ArtifactViewer(file);
  await v2.open();
  const page1 = await v2.rowsFrom(50, 60);
  const page2 = await v2.rowsFrom(50, 60);
  assert.ok(page2.rows[0] !== page1.rows[0], "second page advances");
  // Scroll back one page: seek to the recorded start of page1's first row.
  const startOfPage1 = page1.rowStarts[0];
  await v2.seekTo(startOfPage1);
  const page1again = await v2.rowsFrom(50, 60);
  assert.equal(page1again.rows[0], page1.rows[0], "backward seek restores the exact previous row");
  v2.dispose();

  // --- long single line: bounded segments, full reachability ----------------
  const longFile = join(dir, "long.log");
  writeFileSync(longFile, "A".repeat(100_000) + "\n" + "tail marker");
  const v3 = new ArtifactViewer(longFile, { segmentBytes: 4_096 });
  await v3.open();
  const first = await v3.rowsFrom(3, 80);
  assert.ok(first.rows[0].startsWith("A".repeat(80)), "first rows are the wrapped long line");
  assert.ok(v3.bytesRead <= INDEX_CHUNK + 4_096 + 128, "a long line is read in bounded segments (index chunk + one segment), never whole");
  // Page to the end of the long line, accumulating rows (the final page
  // carries the tail marker and must not be discarded).
  let guard2 = 0;
  let sawMarker = false;
  while (guard2++ < 2_000) {
    const page = await v3.rowsFrom(200, 80);
    if (page.rows.some((r) => r.includes("tail marker"))) sawMarker = true;
    if (page.atEnd) break;
  }
  assert.ok(sawMarker, "content after the long line is reachable");
  // Bound: one index pass + one segment pass (~2x file), never a whole-line
  // buffer and never O(n) re-reads per page.
  assert.ok(v3.bytesRead < 100_000 * 2 + INDEX_CHUNK, `bytes read stays bounded by segments, not line size (${v3.bytesRead})`);
  v3.dispose();

  // --- UTF-8 boundary safety: multibyte char split across segments ----------
  // The snowman is 3 bytes; with segmentBytes 4096 it straddles the 4096
  // boundary — a fresh decoder per segment would lose/replace it.
  const mbFile = join(dir, "multibyte.log");
  writeFileSync(mbFile, "A".repeat(4_094) + "\u2603".repeat(2) + "B".repeat(10) + "\n" + "snowman tail");
  const v4mb = new ArtifactViewer(mbFile, { segmentBytes: 4_096 });
  await v4mb.open();
  let mbRows = [];
  let guard4 = 0;
  let mbAtEnd = false;
  while (guard4++ < 100) {
    const page = await v4mb.rowsFrom(200, 80);
    mbRows = mbRows.concat(page.rows);
    mbAtEnd = page.atEnd;
    if (page.atEnd) break;
  }
  const mbText = mbRows.join("\n");
  assert.equal((mbText.match(/\u2603/g) ?? []).length, 2, "multibyte chars survive segment boundaries exactly once");
  assert.ok(!mbText.includes("\ufffd"), "split multibyte chars do not produce replacement characters");
  assert.ok(mbText.includes("snowman tail"), "content after the split point reachable");
  assert.ok(mbAtEnd, "multibyte file fully paged");
  assert.ok(await v4mb.seekLine(0), "line seek resets decoder state");
  const mbAgain = (await v4mb.rowsFrom(100, 80)).rows.join("\n");
  assert.equal((mbAgain.match(/\u2603/g) ?? []).length, 2, "multibyte chars survive after seek");
  assert.ok(!mbAgain.includes("\ufffd"), "seek does not leave stale decoder bytes");
  v4mb.dispose();

  // --- giant artifact: first page bounded by the viewport -------------------
  const giant = join(dir, "giant.log");
  const chunk = "G".repeat(64 * 1024);
  writeFileSync(giant, "");
  for (let i = 0; i < 80; i++) writeFileSync(giant, chunk + "\n", { flag: "a" }); // ~5 MB
  const giantSize = statSync(giant).size;
  const v4 = new ArtifactViewer(giant);
  await v4.open();
  const firstPage = await v4.rowsFrom(40, 100);
  assert.equal(firstPage.rows.length, 40);
  assert.ok(v4.bytesRead < 512 * 1024, `first page read is bounded (${v4.bytesRead} bytes of ${giantSize})`);
  assert.ok(giantSize > 5 * 1024 * 1024, "fixture really is giant");
  v4.dispose();

  // --- deleted artifact => visible error, never silent ----------------------
  const gone = join(dir, "gone.log");
  writeFileSync(gone, "hello\n");
  const v5 = new ArtifactViewer(gone);
  await v5.open();
  rmSync(gone);
  const afterDelete = await v5.rowsFrom(10, 80);
  assert.equal(afterDelete.error, true, "deleted artifact surfaces a visible error");
  assert.match(afterDelete.rows[0], /disappeared|unavailable/);
  v5.dispose();

  // --- replaced artifact detected -------------------------------------------
  const replaced = join(dir, "replaced.log");
  writeFileSync(replaced, "original\n");
  const v6 = new ArtifactViewer(replaced);
  await v6.open();
  await v6.rowsFrom(5, 80);
  rmSync(replaced);
  writeFileSync(replaced, "new content\n");
  const afterReplace = await v6.rowsFrom(5, 80);
  assert.equal(afterReplace.error, true, "replaced artifact is detected");
  assert.match(afterReplace.rows[0], /replaced/);
  v6.dispose();

  // --- truncated artifact detected ------------------------------------------
  const truncated = join(dir, "truncated.log");
  const longLines = Array.from({ length: 100 }, (_, i) => `line ${i} ${"y".repeat(50)}`).join("\n") + "\n";
  writeFileSync(truncated, longLines);
  const v7 = new ArtifactViewer(truncated);
  await v7.open();
  await v7.rowsFrom(200, 100); // index deep into the file
  writeFileSync(truncated, "line 0\n"); // truncated rewrite, same inode
  const afterTruncate = await v7.rowsFrom(10, 80);
  assert.equal(afterTruncate.error, true, "truncated artifact is detected");
  assert.match(afterTruncate.rows[0], /truncated/);
  v7.dispose();

  // --- dispose closes the fd ------------------------------------------------
  const v8 = new ArtifactViewer(file);
  await v8.open();
  v8.dispose();
  assert.equal(v8.fd, null, "fd closed on dispose");
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log("PASS: paged artifact viewer (real, long-line, giant, deleted, replaced, truncated)");
