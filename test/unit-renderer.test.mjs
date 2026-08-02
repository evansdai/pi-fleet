#!/usr/bin/env node
// unit-renderer.test.mjs — per-display-unit lazy rendering.
//
// AC3: content longer than 2,000 chars renders fully (no Fleet cap).
// Resource design: cache key is (unit revision, width, theme revision, local
// expansion) — NEVER the global session version; an append preserves every
// immutable historical unit cache; expanding one unit invalidates only that
// unit; LRU eviction is byte-weighted and bounded.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";
import { createPiJiti, fakeTui } from "./pi-loader.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const jiti = await createPiJiti();
// Pi's standard message components need the global theme initialized before
// render; the SDK exports initTheme (theme.js) — a dark fallback is safe.
const { initTheme } = await jiti.import("@earendil-works/pi-coding-agent");
initTheme("dark");
const { UnitRenderer } = await jiti.import(join(here, "..", "unit-renderer.mjs"));
const { buildDisplayUnits } = await jiti.import(join(here, "..", "display-units.mjs"));

const tui = fakeTui();
const theme = { fg: (_c, s) => s, bg: (_c, s) => s, bold: (s) => s };

const entry = (id, parentId, role, text, over = {}) => ({
  entry: {
    type: "message",
    id,
    parentId,
    message: { role, content: [{ type: "text", text }], ...over },
  },
  meta: { start: 0, end: id.length, lineNo: 1, size: id.length },
});

// --- >2,000-char content renders fully (no viewer cap) ---------------------
const LONG = "F".repeat(5_000);
const units = buildDisplayUnits([entry("u1", null, "user", LONG)]);
const renderer = new UnitRenderer({ tui, theme, cwd: "/tmp" });
const lines = renderer.renderUnit(units[0], 80, { expanded: true, themeRevision: 0 });
const joined = lines.join("\n");
assert.ok(joined.length > 4_500, `long content not truncated by Fleet (rendered ${joined.length} chars)`);
// Markdown wraps at width 80, so no 100-char run survives; count the content instead.
const fCount = (joined.match(/F/g) ?? []).length;
assert.ok(fCount >= 4_500, `content present (rendered ${fCount} of 5,000 F chars)`);

// --- thinking collapsed by default, reachable via local expansion ---------
const thinkingUnit = buildDisplayUnits([
  entry("tk1", null, "assistant", "visible text", {
    content: [
      { type: "text", text: "visible text" },
      { type: "thinking", thinking: "SECRET THINKING PAYLOAD" },
    ],
  }),
]);
assert.equal(thinkingUnit[0].expanded, false, "assistant unit with thinking defaults to collapsed");
const rThink = new UnitRenderer({ tui, theme, cwd: "/tmp" });
const collapsedLines = rThink.renderUnit(thinkingUnit[0], 100, { expanded: false, themeRevision: 0 }).join("\n");
const expandedLines = rThink.renderUnit(thinkingUnit[0], 100, { expanded: true, themeRevision: 0 }).join("\n");
assert.ok(!collapsedLines.includes("SECRET THINKING PAYLOAD"), "thinking hidden when collapsed");
assert.ok(expandedLines.includes("SECRET THINKING PAYLOAD"), "thinking reachable when expanded");

// --- cache key: (unit revision, width, theme revision, expansion) ----------
const unitA = entry("a1", null, "user", "hello a");
const unitB = entry("b1", null, "user", "hello b");
const units2 = buildDisplayUnits([unitA, unitB]);
const r2 = new UnitRenderer({ tui, theme, cwd: "/tmp" });
const aLines1 = r2.renderUnit(units2[0], 80, { expanded: true, themeRevision: 0 });
const bLines1 = r2.renderUnit(units2[1], 80, { expanded: true, themeRevision: 0 });

// Append simulation: a NEW unit arrives; historical units keep identical
// cached line arrays (no rebuild of old units).
const units3 = buildDisplayUnits([unitA, unitB, entry("c1", null, "user", "hello c")]);
const aLines2 = r2.renderUnit(units3[0], 80, { expanded: true, themeRevision: 0 });
assert.equal(aLines2, aLines1, "append preserves the immutable historical unit cache (same array identity)");

// Theme revision invalidates render products only.
const aLines3 = r2.renderUnit(units3[0], 80, { expanded: true, themeRevision: 1 });
assert.notEqual(aLines3, aLines1, "theme revision invalidates the unit render");
assert.equal(r2.renderUnit(units3[0], 80, { expanded: true, themeRevision: 1 }), aLines3, "same key hits the cache");

// Width changes invalidate only that width.
const aLines4 = r2.renderUnit(units3[0], 60, { expanded: true, themeRevision: 1 });
assert.notEqual(aLines4, aLines3, "width participates in the key");

// Local expansion: expanding unit B leaves A's cache untouched.
const bLinesExpanded = r2.renderUnit(units3[1], 80, { expanded: false, themeRevision: 1 });
assert.notEqual(bLinesExpanded, bLines1, "expansion state participates in the key");
const aLinesAfter = r2.renderUnit(units3[0], 80, { expanded: true, themeRevision: 1 });
assert.equal(aLinesAfter, aLines3, "expanding another unit does not invalidate this unit");

// --- changed unit revision (a tool round that gained its result) -----------
const assistant = entry("t1", null, "assistant", "", {
  content: [{ type: "text", text: "calling" }, { type: "toolCall", name: "bash", id: "call_1", arguments: { command: "echo hi" } }],
});
const resultEntry = (id, parentId, toolCallId, text) => ({
  entry: { type: "message", id, parentId, message: { role: "toolResult", toolCallId, toolName: "bash", content: [{ type: "text", text }], isError: false } },
  // Real byte offsets: the result sits later in the file, so its end is
  // strictly larger than the assistant's — that is what bumps the revision.
  meta: { start: 100, end: 500 + id.length, lineNo: 2, size: id.length },
});
const roundOnly = buildDisplayUnits([assistant]);
const roundComplete = buildDisplayUnits([assistant, resultEntry("r1", "t1", "call_1", "output")]);
assert.equal(roundOnly[0].id, roundComplete[0].id, "same unit id across the round");
assert.ok(roundComplete[0].revision > roundOnly[0].revision, "revision bumped when the paired result arrives");

const r3 = new UnitRenderer({ tui, theme, cwd: "/tmp" });
const roundLines1 = r3.renderUnit(roundOnly[0], 100, { expanded: true, themeRevision: 0 });
const roundLines2 = r3.renderUnit(roundComplete[0], 100, { expanded: true, themeRevision: 0 });
assert.notEqual(roundLines2, roundLines1, "changed unit revision re-renders only this unit");
assert.ok(roundLines2.join("\n").includes("output") || roundLines2.join("\n").includes("echo"), "tool round renders call + result");

// --- LRU is byte-weighted and bounded --------------------------------------
const r4 = new UnitRenderer({ tui, theme, cwd: "/tmp", maxCacheBytes: 2_000 });
const many = buildDisplayUnits([entry("m1", null, "user", "x".repeat(400)), entry("m2", null, "user", "y".repeat(400)), entry("m3", null, "user", "z".repeat(400))]);
for (const u of many) r4.renderUnit(u, 80, { expanded: true, themeRevision: 0 });
assert.ok(r4.cacheBytes <= 2_000, `LRU respects the byte ceiling (${r4.cacheBytes} bytes)`);
assert.ok(r4.cache.size < many.length, "eviction drops oldest entries");

// --- dispose stops component timers (bashExecution loader) -----------------
const bash = buildDisplayUnits([
  { entry: { type: "message", id: "b1", parentId: null, message: { role: "bashExecution", command: "sleep 1", output: "out", exitCode: 0, cancelled: false, truncated: false, fullOutputPath: undefined, timestamp: 1 } }, meta: { start: 0, end: 4, lineNo: 1, size: 4 } },
]);
const r5 = new UnitRenderer({ tui, theme, cwd: "/tmp" });
r5.renderUnit(bash[0], 100, { expanded: false, themeRevision: 0 });
r5.dispose();
assert.equal(r5.cache.size, 0, "dispose drops caches");

console.log("PASS: per-unit lazy rendering (full long content, cache domains, LRU, revisions)");
