#!/usr/bin/env node
// fleet-record-v2.test.mjs — v2 record contract + session-scope correlation.
//
// AC1/AC6/AC7: synthetic records with two parent session ids + one v1 record
// -> the session filter returns only the invoking session's v2 records; v1
// and legacy records never leak into the scoped roster; invalid records stay
// visible (never silently masked) but are not listable runs.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FLEET_RUN_RECORD_VERSION,
  assertFleetRunRecordV2,
  classifyFleetRecord,
  scanFleetRecords,
  validateFleetRunRecordV2,
} from "../fleet-record-v2.mjs";

const startedAt = 1_800_000_000_000;
const v2 = (over = {}) => ({
  version: 2,
  source: "pi-subagents",
  id: "run-1",
  agent: "worker",
  status: "running",
  startedAt,
  finishedAt: null,
  prompt: "Prove the v2 contract",
  sessionFile: null,
  error: null,
  parentSessionId: "sess-A",
  ...over,
});

// --- validation -----------------------------------------------------------

assert.deepEqual(assertFleetRunRecordV2(v2()), v2());
assert.match(validateFleetRunRecordV2(v2({ parentSessionId: "" })).join("\n"), /parentSessionId must be a non-empty string/);
const { parentSessionId: _ps, ...noParent } = v2();
assert.match(validateFleetRunRecordV2(noParent).join("\n"), /missing field: parentSessionId/);
assert.match(validateFleetRunRecordV2(v2({ sessionFile: "" })).join("\n"), /sessionFile must be null or a non-empty string/);
assert.match(validateFleetRunRecordV2(v2({ version: 1 })).join("\n"), /version must be 2/);
assert.deepEqual(validateFleetRunRecordV2(v2({ sessionFile: null })), [], "running record with null sessionFile is valid (starting state)");
assert.deepEqual(validateFleetRunRecordV2(v2({ status: "succeeded", finishedAt: startedAt + 5, sessionFile: "/tmp/x.jsonl", error: null })), [], "terminal v2 with a session file is valid");
assert.deepEqual(validateFleetRunRecordV2(v2({ status: "failed", finishedAt: startedAt + 5, error: "boom" })), [], "terminal v2 without a session file is valid");

// --- classification -------------------------------------------------------

assert.equal(classifyFleetRecord(v2()).kind, "v2");
assert.equal(classifyFleetRecord({ ...v2(), parentSessionId: undefined }).kind, "invalid");
assert.equal(classifyFleetRecord({ version: 1, source: "s", id: "i", agent: "a", status: "succeeded", startedAt: 1, finishedAt: 2, prompt: "p", sessionFile: "/tmp/s.jsonl", error: null }).kind, "v1");
assert.equal(classifyFleetRecord({ source: "s", id: "i", agent: "a", status: "succeeded", startedAt: 1, finishedAt: 2, prompt: "p", sessionFile: "/tmp/s.jsonl", error: null }).kind, "legacy");
assert.equal(classifyFleetRecord({ ...v2(), version: 0 }).kind, "invalid");
assert.equal(classifyFleetRecord(null).kind, "invalid");
assert.equal(classifyFleetRecord([]).kind, "invalid");

// --- session-scope correlation (AC1/AC6) ----------------------------------

const dir = mkdtempSync(join(tmpdir(), "fleet-record-v2-"));
try {
  const source = join(dir, "pi-subagents");
  mkdirSync(source, { recursive: true });
  // Two runs for session A, one for session B, one v1, one invalid JSON.
  writeFileSync(join(source, "a1.json"), JSON.stringify(v2({ id: "a1", sessionFile: "/tmp/a1.jsonl" })));
  writeFileSync(join(source, "a2.json"), JSON.stringify(v2({ id: "a2", status: "succeeded", finishedAt: startedAt + 5, sessionFile: "/tmp/a2.jsonl", error: null })));
  writeFileSync(join(source, "b1.json"), JSON.stringify(v2({ id: "b1", parentSessionId: "sess-B", sessionFile: "/tmp/b1.jsonl" })));
  writeFileSync(join(source, "v1.json"), JSON.stringify({ version: 1, source: "pi-subagents", id: "v1", agent: "a", status: "succeeded", startedAt: 1, finishedAt: 2, prompt: "p", sessionFile: "/tmp/v1.jsonl", error: null }));
  writeFileSync(join(source, "garbage.json"), "{not json\n");

  const all = scanFleetRecords(dir);
  const scoped = all.filter((e) => e.kind === "v2" && e.record.parentSessionId === "sess-A");
  assert.deepEqual(scoped.map((e) => e.id).sort(), ["a1", "a2"], "only sess-A v2 records are scoped");
  assert.ok(all.some((e) => e.kind === "v1"), "v1 records remain classified for the legacy CLI");
  const invalid = all.filter((e) => e.kind === "invalid");
  assert.equal(invalid.length, 1, "malformed record stays visible as invalid");
  assert.match(invalid[0].errors.join(" "), /invalid JSON|Unexpected|unreadable/, "invalid record carries a visible diagnostic");

  // Legacy CLI path: v2 accepted, invalid skipped (exercised by record-versions.sh).
  const { classifyFleetRecord: c2 } = await import("../fleet-record-v2.mjs");
  assert.equal(c2(v2()).kind, "v2");
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log("PASS: FleetRunRecord v2 validation, classification, and session-scope correlation");
