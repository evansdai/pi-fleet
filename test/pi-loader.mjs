// pi-loader.mjs — shared test bootstrap: resolve the pi install the same way
// pi itself does (`command -v pi` -> realpath -> package dir) and return a
// jiti instance with the same module aliases pi's extension loader installs
// (@earendil-works/pi-coding-agent + @earendil-works/pi-tui). Component tests
// (unit-renderer, fleet-browser) import pi packages through this jiti.
import { execSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

export function piPackageDir() {
  const piBin = execSync("command -v pi", { encoding: "utf8" }).trim();
  return realpathSync(piBin).replace(/\/dist\/.*$/, "");
}

export async function createPiJiti() {
  const piPkg = piPackageDir();
  const { createJiti } = await import(pathToFileURL(`${piPkg}/node_modules/jiti/lib/jiti-static.mjs`).href);
  return createJiti(import.meta.url, {
    interopDefault: true,
    tryNative: false,
    alias: {
      "@earendil-works/pi-coding-agent": `${piPkg}/dist/index.js`,
      "@earendil-works/pi-tui": `${piPkg}/node_modules/@earendil-works/pi-tui/dist/index.js`,
    },
  });
}

/** Minimal fake TUI with terminal mode writes and editor stop/start hooks. */
export function fakeTui(columns = 120, rows = 40) {
  const writes = [];
  return {
    terminal: { columns, rows, writes, write(data) { writes.push(data); } },
    requestRender() {},
    stop() {},
    start() {},
  };
}

/** Minimal theme stub for our own chrome styling (fg/bg/bold). */
export function fakeTheme() {
  const fg = (_color, s) => s;
  return { fg, bg: (_color, s) => s, bold: (s) => s };
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
