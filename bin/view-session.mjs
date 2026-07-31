#!/usr/bin/env node
// view-session.mjs — render a pi v3 session JSONL to ANSI stdout (for `less -R`).
// Resolves the pi install from `which pi` (mirrors the jiti self-test bootstrap in
// .trellis/spec/extensions/typescript-guidelines.md). No pi-tui, no external ANSI dep.
//
// Modes:
//   view-session.mjs <session.jsonl>            # full chronological transcript
//   view-session.mjs --preview <session.jsonl>  # compact summary for the pi-fleet
//                                               # fzf preview pane: prompt + tool
//                                               # calls (working record) + final
//                                               # response. The fzf preview shows
//                                               # the TOP of the piped output, and
//                                               # a subagent prompt is often 30+
//                                               # lines, so the full mode would
//                                               # swallow the preview with the
//                                               # prompt alone — never showing the
//                                               # work or the answer.
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { execSync } from "node:child_process";

const args = process.argv.slice(2);
const preview = args.includes("--preview");
const file = args.find((a) => !a.startsWith("--"));
if (!file) { console.error("usage: view-session.mjs [--preview] <session.jsonl>"); process.exit(2); }

// Resolve pi package dir: realpath of the `pi` bin -> .../<pkg>/dist/cli.js -> pkg dir.
let piBin;
try { piBin = execSync("command -v pi", { encoding: "utf8" }).trim(); }
catch { console.error("view-session.mjs: `pi` not found on PATH (needed to locate the pi SDK)."); process.exit(1); }
const piPkg = fs.realpathSync(piBin).replace(/\/dist\/.*$/, "");
const { parseSessionEntries, buildSessionContext } = await import(
  pathToFileURL(piPkg + "/dist/index.js")
);

const esc = (s) => `\x1b[${s}m`;
const D = esc("2"), R = esc("0"), C = esc("36"), G = esc("32"), Y = esc("33");
// Full mode: generous per-field cap with a truncation notice.
// Preview mode: tight caps, no notice (keeps the summary to a screenful).
const FULL = 2000;
const PV = { user: 200, toolCall: 80, response: 800 };
const trunc = (s, n, quiet = false) =>
  typeof s !== "string" ? String(s) :
  s.length > n ? (quiet ? s.slice(0, n) : s.slice(0, n) + `${R}\n…[truncated ${s.length - n} chars]`) : s;
const out = (s) => process.stdout.write(s + "\n");

const textOf = (content) =>
  typeof content === "string" ? content : (content ?? []).map((c) => c.type === "text" ? c.text : c.type === "image" ? "[image]" : "").join("");

// A running fleet record may be written before pi persists the session JSONL
// (pi creates the file lazily on the first assistant message). Tolerate a
// not-yet-created file (ENOENT) instead of crashing the fzf preview / open;
// other read errors (permissions, I/O) surface normally.
let raw;
try {
  raw = fs.readFileSync(file, "utf8");
} catch (e) {
  if (e.code === "ENOENT") {
    out(`${D}(session file not yet written — run still starting)${R}`);
    process.exit(0);
  }
  console.error(`view-session.mjs: ${e.message}`);
  process.exit(1);
}
const entries = parseSessionEntries(raw);
const { messages } = buildSessionContext(entries);

if (preview) {
  // Compact summary: prompt + tool calls (names + brief args = the working
  // record) + final response. Tool *results* are omitted (verbose file dumps;
  // available in the full Enter->less view) so the response fits the fzf preview,
  // which only shows the TOP of the piped output.
  const userText = messages.find((m) => m.role === "user");
  const toolCalls = [];
  let finalText = "";
  for (const m of messages) {
    if (m.role === "assistant") {
      for (const c of m.content) {
        if (c.type === "toolCall") toolCalls.push(c);
        else if (c.type === "text" && c.text && c.text.trim()) finalText = c.text;
      }
    }
  }
  out(`${D}▸ user${R}`); out(trunc(textOf(userText?.content), PV.user, true));
  const CAP = 20;
  out(`${D}▸ tools (${toolCalls.length})${R}`);
  for (const c of toolCalls.slice(0, CAP))
    out(`${C}↳ ${c.name}${R} ${trunc(JSON.stringify(c.arguments), PV.toolCall, true)}`);
  if (toolCalls.length > CAP) out(`${D}… +${toolCalls.length - CAP} more (press Enter for full transcript)${R}`);
  out(`${D}▸ response${R}`); out(trunc(finalText || "(no text response)", PV.response, true));
  process.exit(0);
}

// Full chronological transcript.
for (const m of messages) {
  if (m.role === "user") { out(`${D}▸ user${R}`); out(trunc(textOf(m.content), FULL)); }
  else if (m.role === "assistant") {
    out(`${D}▸ assistant${R}` + (m.errorMessage ? ` ${Y}error: ${trunc(m.errorMessage, FULL)}${R}` : ""));
    for (const c of m.content) {
      if (c.type === "thinking") out(`${D}${trunc(c.thinking, FULL)}${R}`);
      else if (c.type === "text") out(trunc(c.text, FULL));
      else if (c.type === "toolCall") out(`${C}↳ ${c.name}${R} ${trunc(JSON.stringify(c.arguments), FULL)}`);
    }
  } else if (m.role === "toolResult") {
    const col = m.isError ? Y : G;
    out(`${col}↩ ${m.toolName}${R}${m.isError ? " (error)" : ""} ${trunc(textOf(m.content), FULL)}`);
  } else if (m.role === "custom") {
    out(`${D}▸ ${m.customType || "custom"}${R}`); out(`${D}${trunc(textOf(m.content), FULL)}${R}`);
  } else {
    out(`${D}▸ ${m.role}${R}`); out(`${D}${trunc(JSON.stringify(m), FULL)}${R}`);
  }
}