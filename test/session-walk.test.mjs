#!/usr/bin/env node
// session-walk.test.mjs — active-branch projection with compaction.
//
// AC3: pre-compaction messages on the active branch remain reachable,
// abandoned branches are excluded, compaction/branch-summary events render,
// retained-tail entries are not duplicated.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSessionIndex } from "../session-index.mjs";
import { buildDisplayUnits } from "../display-units.mjs";

const dir = mkdtempSync(join(tmpdir(), "fleet-session-walk-"));
const file = join(dir, "session.jsonl");

const msg = (id, parentId, role, text) =>
  JSON.stringify({ type: "message", id, parentId, timestamp: "2026-01-01T00:00:00.000Z", message: { role, content: [{ type: "text", text }] } }) + "\n";
const compaction = (id, parentId, summary, retainedTail) =>
  JSON.stringify({ type: "compaction", id, parentId, timestamp: "2026-01-01T00:00:00.000Z", summary, tokensBefore: 5000, ...(retainedTail ? { retainedTail } : {}) }) + "\n";
const branchSummary = (id, parentId, fromId, summary) =>
  JSON.stringify({ type: "branch_summary", id, parentId, timestamp: "2026-01-01T00:00:00.000Z", fromId, summary }) + "\n";

// Tree:
//   e1(user) -- e2(assistant) -- e3(user) -- e4(compaction, retainedTail=[e3])
//        \-- b1(branch_summary from e1) -- b2(user)   <- abandoned branch
//   e4 -- e5(user) -- e6(assistant)        <- current leaf
try {
  writeFileSync(
    file,
    msg("e1", null, "user", "pre-compaction prompt") +
      msg("e2", "e1", "assistant", "pre-compaction reply") +
      msg("e3", "e2", "user", "kept in retained tail") +
      compaction("e4", "e3", "Everything before was summarized.", [{ role: "user", content: [{ type: "text", text: "kept in retained tail" }] }]) +
      branchSummary("b1", "e1", "e4", "Abandoned branch explored X") +
      msg("b2", "b1", "user", "abandoned branch message") +
      msg("e5", "e4", "user", "post-compaction prompt") +
      msg("e6", "e5", "assistant", "post-compaction reply"),
  );
  const index = createSessionIndex(file);
  await index.open();
  assert.equal(index.leafId, "e6");

  const projected = index.projectActiveBranch();
  const ids = projected.map((p) => p.entry.id);
  assert.deepEqual(ids, ["e1", "e2", "e3", "e4", "e5", "e6"], "active branch walks root->leaf through the compaction");
  assert.ok(!ids.includes("b1") && !ids.includes("b2"), "abandoned branch excluded");

  const units = buildDisplayUnits(projected);
  const kinds = units.map((u) => u.kind);
  assert.deepEqual(kinds, ["user", "assistant", "user", "compaction", "user", "assistant"], "user/assistant/compaction units in order");
  assert.ok(!units.some((u) => u.entry?.retainedTail), "retainedTail is not materialized as duplicate units");
  assert.equal(units.filter((u) => u.kind === "compaction").length, 1);

  // Compaction unit carries the summary for the collapsed row.
  const compactionUnit = units.find((u) => u.kind === "compaction");
  assert.match(compactionUnit.entry.summary, /summarized/);
  index.dispose();

  // Branch summary ON the active path renders as a unit.
  const file2 = join(dir, "with-branch.jsonl");
  writeFileSync(
    file2,
    msg("e1", null, "user", "root") +
      branchSummary("b1", "e1", "e2", "Branch explored approach A") +
      msg("e3", "b1", "user", "post-branch prompt") +
      msg("e4", "e3", "assistant", "post-branch reply"),
  );
  const index2 = createSessionIndex(file2);
  await index2.open();
  assert.equal(index2.leafId, "e4");
  const units2 = buildDisplayUnits(index2.projectActiveBranch());
  assert.deepEqual(
    units2.map((u) => u.kind),
    ["user", "branchSummary", "user", "assistant"],
    "branch_summary entry on the active path renders as a unit",
  );
  assert.match(units2.find((u) => u.kind === "branchSummary").entry.summary, /approach A/);
  index2.dispose();
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log("PASS: active-branch walk (compaction, abandoned branch, retained tail dedup)");
