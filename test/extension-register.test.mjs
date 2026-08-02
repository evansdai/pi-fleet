#!/usr/bin/env node
// extension-register.test.mjs — prove index.ts registers exactly one `/fleet`
// command with a handler, loaded the same way pi loads extensions (pi's jiti).
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const extPath = join(here, "..", "index.ts");

// Shared loader: resolves the pi install and installs the same module
// aliases pi's extension loader uses (incl. @earendil-works/pi-tui, which
// fleet-browser.mjs imports for matchesKey/truncateToWidth/visibleWidth).
const { createPiJiti } = await import("./pi-loader.mjs");
const jiti = await createPiJiti();

const mod = await jiti.import(extPath);
assert.equal(typeof mod.default, "function", "index.ts must default-export the extension setup function");

const commands = [];
const shortcuts = [];
const stubPi = {
  registerCommand: (name, def) => commands.push({ name, hasHandler: typeof def?.handler === "function" }),
  registerShortcut: (key, def) => shortcuts.push({ key, hasHandler: typeof def?.handler === "function" }),
};
await mod.default(stubPi);

assert.deepEqual(commands, [{ name: "fleet", hasHandler: true }],
  "index.ts must register exactly one 'fleet' command with a handler");
assert.deepEqual(shortcuts, [{ key: "ctrl+s", hasHandler: true }],
  "pi-fleet must own the ctrl+s shortcut");
console.log("PASS: index.ts registers /fleet and ctrl+s handlers (loaded via pi jiti)");