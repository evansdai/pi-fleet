#!/usr/bin/env node
// extension-register.test.mjs — prove index.ts registers exactly one `/fleet`
// command with a handler, loaded the same way pi loads extensions (pi's jiti).
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { pathToFileURL, fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const extPath = join(here, "..", "index.ts");

// Resolve the pi package dir the same way view-session.mjs does.
const piBin = execSync("command -v pi", { encoding: "utf8" }).trim();
const piPkg = realpathSync(piBin).replace(/\/dist\/.*$/, "");
const jitiPath = `${piPkg}/node_modules/jiti/lib/jiti-static.mjs`;
const { createJiti } = await import(pathToFileURL(jitiPath).href);
const jiti = createJiti(import.meta.url, {
  interopDefault: true,
  tryNative: false,
  alias: { "@earendil-works/pi-coding-agent": `${piPkg}/dist/index.js` },
});

const mod = await jiti.import(extPath);
assert.equal(typeof mod.default, "function", "index.ts must default-export the extension setup function");

const recorded = [];
const stubPi = {
  registerCommand: (name, def) => {
    recorded.push({ name, hasHandler: typeof def?.handler === "function" });
  },
};
await mod.default(stubPi);

assert.deepEqual(recorded, [{ name: "fleet", hasHandler: true }],
  "index.ts must register exactly one 'fleet' command with a handler");
console.log("PASS: index.ts registers exactly one /fleet command with a handler (loaded via pi jiti)");