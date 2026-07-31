#!/usr/bin/env node
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertFleetRunRecordV1,
  validateFleetRunRecordV1,
  writeFleetRunRecordV1,
} from "../fleet-record-v1.mjs";

const startedAt = 1_800_000_000_000;
const base = {
  version: 1,
  source: "proof-producer",
  id: "run-1",
  agent: "worker",
  startedAt,
  prompt: "Prove the record contract",
  sessionFile: "/tmp/proof-session.jsonl",
};
const fixtures = [
  { ...base, status: "running", finishedAt: null, error: null },
  { ...base, status: "succeeded", finishedAt: startedAt + 1, error: null },
  { ...base, status: "failed", finishedAt: startedAt + 2, error: "proof failure" },
  { ...base, status: "cancelled", finishedAt: startedAt + 3, error: "cancelled" },
];

for (const fixture of fixtures) assert.equal(assertFleetRunRecordV1(fixture), fixture);
assert.match(validateFleetRunRecordV1({ version: 1, source: "partial" }).join("\n"), /missing field: sessionFile/);
assert.match(validateFleetRunRecordV1({ ...fixtures[0], version: 2 }).join("\n"), /version must be 1 when present/);
assert.match(validateFleetRunRecordV1({ ...fixtures[0], version: null }).join("\n"), /version must be 1 when present/);
const { version: _version, ...legacyRunning } = fixtures[0];
assert.deepEqual(validateFleetRunRecordV1(legacyRunning), [], "unversioned current records remain valid v1 during migration");
assert.match(validateFleetRunRecordV1({ ...fixtures[0], finishedAt: startedAt + 1 }).join("\n"), /running records/);
assert.match(validateFleetRunRecordV1({ ...fixtures[2], error: null }).join("\n"), /failed records must have a non-empty error/);
assert.match(validateFleetRunRecordV1({ ...fixtures[3], error: null }).join("\n"), /versioned cancelled records must have a non-empty diagnostic/);
const { version: _cancelledVersion, ...legacyCancelled } = fixtures[3];
assert.deepEqual(validateFleetRunRecordV1({ ...legacyCancelled, error: null }), [], "legacy cancelled records without diagnostics remain readable");

const dir = mkdtempSync(join(tmpdir(), "fleet-record-v1-"));
try {
  const file = join(dir, "proof-producer", "run-1.json");
  writeFleetRunRecordV1(file, fixtures[0]);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), fixtures[0]);
  if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);

  assert.throws(() => writeFleetRunRecordV1(file, { ...fixtures[1], sessionFile: "" }), /Invalid FleetRunRecord v1/);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), fixtures[0], "invalid replacement must preserve the old record");

  writeFleetRunRecordV1(file, fixtures[1]);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), fixtures[1]);
  assert.deepEqual(readdirSync(join(dir, "proof-producer")), ["run-1.json"], "atomic replacement must leave no temp file");
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log("PASS: FleetRunRecord v1 running/terminal/invalid/partial/atomic replacement conformance");
