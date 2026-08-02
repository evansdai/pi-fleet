// fleet-record-v2.mjs — the strict FleetRunRecord v2 disk contract + record
// classification shared by the in-process `/fleet` UI and the legacy CLI.
//
// v2 = v1 fields + required non-empty `parentSessionId`; `sessionFile` is
// nullable (a running record may be published at spawn, before the child
// session JSONL path is derivable). v1 stays closed and unchanged in
// fleet-record-v1.mjs — v2 is a separate schema, not an optional-field hack.
//
// Classification (used by both consumers so the "what is a valid record"
// policy lives in one place):
//   v2       -> strict v2 validation
//   v1       -> strict v1 validation (fleet-record-v1.mjs)
//   legacy   -> unversioned pre-migration record (permissive v1 subset)
//   invalid  -> everything else (never silently shown as a run)
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { validateFleetRunRecordV1 } from "./fleet-record-v1.mjs";

export const FLEET_RUN_RECORD_VERSION = 2;
export const FLEET_RUN_STATUSES = ["running", "succeeded", "failed", "cancelled"];

const ALLOWED_FIELDS = new Set([
  "version", "source", "id", "agent", "status", "startedAt", "finishedAt",
  "prompt", "sessionFile", "error", "parentSessionId",
]);

/**
 * Validate the v2 disk contract. `parentSessionId` must be a non-empty string
 * (the invoking primary session UUID); `sessionFile` may be null (starting
 * state) or a non-empty string.
 */
export function validateFleetRunRecordV2(value) {
  const errors = [];
  if (!value || typeof value !== "object" || Array.isArray(value)) return ["record must be an object"];

  const required = [
    "source", "id", "agent", "status", "startedAt", "finishedAt",
    "prompt", "error", "parentSessionId",
  ];
  for (const key of required) if (!Object.hasOwn(value, key)) errors.push(`missing field: ${key}`);
  for (const key of Object.keys(value)) if (!ALLOWED_FIELDS.has(key)) errors.push(`unexpected field: ${key}`);

  if (value.version !== FLEET_RUN_RECORD_VERSION) errors.push("version must be 2");
  for (const key of ["source", "id", "agent", "parentSessionId"]) {
    if (typeof value[key] !== "string" || value[key].trim() === "") {
      errors.push(`${key} must be a non-empty string`);
    }
  }
  if (typeof value.prompt !== "string") errors.push("prompt must be a string");
  if (!FLEET_RUN_STATUSES.includes(value.status)) errors.push("status must be running, succeeded, failed, or cancelled");
  if (!Number.isSafeInteger(value.startedAt) || value.startedAt < 0) errors.push("startedAt must be a non-negative integer");
  if (value.finishedAt !== null && (!Number.isSafeInteger(value.finishedAt) || value.finishedAt < value.startedAt)) {
    errors.push("finishedAt must be null or an integer no earlier than startedAt");
  }
  if (value.error !== null && typeof value.error !== "string") errors.push("error must be null or a string");
  if (value.sessionFile !== null && (typeof value.sessionFile !== "string" || value.sessionFile.trim() === "")) {
    errors.push("sessionFile must be null or a non-empty string");
  }

  if (value.status === "running") {
    if (value.finishedAt !== null) errors.push("running records must have finishedAt=null");
    if (value.error !== null) errors.push("running records must have error=null");
  } else if (value.finishedAt === null) {
    errors.push("terminal records must have finishedAt");
  }
  if (value.status === "succeeded" && value.error !== null) errors.push("succeeded records must have error=null");
  if (value.status === "failed" && (typeof value.error !== "string" || value.error.trim() === "")) {
    errors.push("failed records must have a non-empty error");
  }
  if (value.status === "cancelled" && (typeof value.error !== "string" || value.error.trim() === "")) {
    errors.push("cancelled records must have a non-empty diagnostic");
  }
  return errors;
}

export function assertFleetRunRecordV2(value) {
  const errors = validateFleetRunRecordV2(value);
  if (errors.length) throw new TypeError(`Invalid FleetRunRecord v2: ${errors.join("; ")}`);
  return value;
}

/**
 * Classify a raw parsed record. `record` is always returned (may be the raw
 * value when unparseable-as-object); `errors` is non-empty only for invalid.
 */
export function classifyFleetRecord(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { kind: "invalid", record: value, errors: ["record must be an object"] };
  }
  if (value.version === FLEET_RUN_RECORD_VERSION) {
    const errors = validateFleetRunRecordV2(value);
    return errors.length
      ? { kind: "invalid", record: value, errors }
      : { kind: "v2", record: value, errors: [] };
  }
  if (value.version === 1) {
    const errors = validateFleetRunRecordV1(value);
    return errors.length
      ? { kind: "invalid", record: value, errors }
      : { kind: "v1", record: value, errors: [] };
  }
  if (value.version === undefined) {
    // Legacy unversioned record (migration era): permissive v1 subset — a
    // sessionFile is required because there is no parent-session attribution.
    const errors = [];
    for (const key of ["source", "id", "agent", "status", "prompt", "sessionFile"]) {
      if (typeof value[key] !== "string" || value[key].trim() === "") errors.push(`${key} must be a non-empty string`);
    }
    if (!Number.isSafeInteger(value.startedAt) || value.startedAt < 0) errors.push("startedAt must be a non-negative integer");
    return errors.length
      ? { kind: "invalid", record: value, errors }
      : { kind: "legacy", record: value, errors: [] };
  }
  return { kind: "invalid", record: value, errors: [`unsupported version: ${JSON.stringify(value.version)}`] };
}

/**
 * Scan a fleet runs root (`<root>/<source>/<id>.json`) and classify every
 * record file. Reads are synchronous (bounded by retained record count; the
 * roster index escalation at ~1,000 records is a deferred design trigger).
 * Returns entries sorted by startedAt descending.
 */
export function scanFleetRecords(runsDir) {
  const results = [];
  let sources = [];
  try {
    sources = readdirSync(runsDir, { withFileTypes: true });
  } catch {
    return results; // no runs dir yet
  }
  for (const source of sources) {
    if (!source.isDirectory()) continue;
    if (source.name.startsWith(".")) continue;
    let files = [];
    try {
      files = readdirSync(join(runsDir, source.name));
    } catch {
      continue; // unreadable source dir: skip (roster still shows the rest)
    }
    for (const file of files) {
      if (!file.endsWith(".json")) continue;
      const path = join(runsDir, source.name, file);
      let raw;
      let parseError = null;
      try {
        raw = readFileSync(path, "utf8");
      } catch (error) {
        parseError = error;
      }
      let value = null;
      if (raw !== undefined) {
        try {
          value = JSON.parse(raw);
        } catch (error) {
          parseError = error;
        }
      }
      const classification = parseError ? { kind: "invalid", record: null, errors: [`unreadable: ${parseError.message}`] } : classifyFleetRecord(value);
      results.push({ ...classification, file: path, source: source.name, id: file.slice(0, -5) });
    }
  }
  results.sort((a, b) => ((b.record?.startedAt ?? 0) - (a.record?.startedAt ?? 0)) || a.file.localeCompare(b.file));
  return results;
}
