#!/usr/bin/env node
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createPiJiti, fakeTheme, fakeTui, sleep } from "./pi-loader.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const jiti = await createPiJiti();
const { initTheme } = await jiti.import("@earendil-works/pi-coding-agent");
initTheme("dark");
const {
  FleetBrowser,
  SGR_MOUSE_DISABLE,
  SGR_MOUSE_ENABLE,
  parseSgrMousePackets,
} = await jiti.import(join(here, "..", "fleet-browser.mjs"));
const { resolveEditorCommand } = await jiti.import(join(here, "..", "index.ts"));

const dir = mkdtempSync(join(tmpdir(), "fleet-input-editor-"));
const runsDir = join(dir, "runs");
mkdirSync(runsDir, { recursive: true });
const artifact = join(dir, "artifact.txt");
writeFileSync(artifact, Array.from({ length: 80 }, (_, i) => `before-${i}`).join("\n"));

const waitFor = async (predicate, ms = 3000) => {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (predicate()) return true;
    await sleep(20);
  }
  return predicate();
};

const settings = join(dir, "settings.json");
const oldVisual = process.env.VISUAL;
const oldEditor = process.env.EDITOR;
try {
  writeFileSync(settings, JSON.stringify({ externalEditor: "custom-editor --wait" }));
  assert.equal(resolveEditorCommand(settings), "custom-editor --wait");
  writeFileSync(settings, "{}");
  process.env.VISUAL = "visual-editor";
  process.env.EDITOR = "env-editor";
  assert.equal(resolveEditorCommand(settings), "visual-editor");
  delete process.env.VISUAL;
  assert.equal(resolveEditorCommand(settings), "env-editor");
  delete process.env.EDITOR;
  assert.equal(resolveEditorCommand(settings), process.platform === "win32" ? "notepad" : "nvim");
  writeFileSync(settings, "not json");
  assert.throws(() => resolveEditorCommand(settings), SyntaxError);

  assert.deepEqual(parseSgrMousePackets("\x1b[<64;3;4M\x1b[<65;3;4M").map((p) => p.code), [64, 65]);
  assert.equal(parseSgrMousePackets("\x1b[<64;3"), null);

  const tui = fakeTui(100, 24);
  let stopCount = 0;
  let startCount = 0;
  const renders = [];
  tui.stop = () => { stopCount += 1; };
  tui.start = () => { startCount += 1; };
  tui.requestRender = (force) => renders.push(force);
  const browser = new FleetBrowser({
    tui,
    theme: fakeTheme(),
    done: () => {},
    sessionId: "session",
    runsDir,
    cwd: dir,
    editorCommand: `${process.execPath} -e f=require('fs');p=process.argv[1];f.writeFileSync(p+'.tmp','after-edit');f.renameSync(p+'.tmp',p)`,
  });
  try {
    assert.equal(tui.terminal.writes[0], SGR_MOUSE_ENABLE);

    browser.roster = [{ id: "a" }, { id: "b" }];
    browser.selectedId = "b";
    browser.focus = "roster";
    browser.handleInput("\x1b[<64;1;1M");
    assert.equal(browser.selectedId, "a", "wheel up moves roster selection up");
    browser.handleInput("\x1b[<65;1;1m");
    assert.equal(browser.selectedId, "a", "mouse-release packets do not scroll");
    browser.handleInput("\x1b[<65;1;1M");
    assert.equal(browser.selectedId, "b", "wheel down moves roster selection down");

    browser.focus = "detail";
    browser.followAtBottom = true;
    browser._scrollBy = (delta) => {
      assert.equal(delta, -3);
      browser.followAtBottom = false;
    };
    browser.handleInput("\x1b[<64;1;1M");
    assert.equal(browser.followAtBottom, false, "detail wheel uses the existing pause path");

    const originalModalScroll = browser._modalScroll.bind(browser);
    let modalDelta = null;
    browser._modalScroll = (delta) => { modalDelta = delta; };
    browser.modal = { viewer: new (await jiti.import(join(here, "..", "artifact-viewer.mjs"))).ArtifactViewer(artifact), rows: [], error: null, atEnd: false, hist: [], gen: 0 };
    await browser._modalFill();
    browser.handleInput("\x1b[<65;1;1M");
    assert.equal(modalDelta, 3, "artifact wheel routes to modal scrolling");
    browser._modalScroll = originalModalScroll;

    browser.handleInput("\x07");
    assert.ok(await waitFor(() => startCount === 1), "Ctrl+G waits for editor and restarts TUI");
    assert.equal(stopCount, 1);
    assert.equal(startCount, 1);
    assert.equal(tui.terminal.writes.includes(SGR_MOUSE_DISABLE), true, "mouse mode is disabled before external editor handoff");
    assert.equal(tui.terminal.writes.at(-1), SGR_MOUSE_ENABLE, "mouse mode is restored after TUI restart");
    assert.equal(renders.includes(true), true, "editor handoff forces redraw");
    assert.ok(await waitFor(() => browser.modal?.rows?.join("\n").includes("after-edit")), "fresh viewer displays the saved artifact after editor exit");
    assert.equal((await import("node:fs")).readFileSync(artifact, "utf8"), "after-edit", "editor changed the original artifact");

    browser.editorCommand = `${process.execPath} -e process.exit(7)`;
    await browser._editArtifact();
    assert.match(browser.modal.error, /editor exited with code 7/);

    browser.editorCommand = "definitely-no-such-editor-fleet-test";
    await browser._editArtifact();
    assert.match(browser.modal.error, /editor failed to launch/);
    assert.equal(stopCount, 3);
    assert.equal(startCount, 3, "TUI is restored on success and failures");

    browser.modal.viewer.dispose();
    browser.modal = { viewer: new (await jiti.import(join(here, "..", "artifact-viewer.mjs"))).ArtifactViewer(join(dir, "missing.txt")), rows: [], error: null, atEnd: false, hist: [], gen: 0 };
    await browser._editArtifact();
    assert.match(browser.modal.error, /artifact unavailable/);
    assert.equal(stopCount, 3, "an unavailable artifact is not launched");
  } finally {
    browser.dispose();
  }
  assert.equal(tui.terminal.writes.at(-1), SGR_MOUSE_DISABLE);

  const disposedTui = fakeTui(100, 24);
  let disposedStopCount = 0;
  let disposedStartCount = 0;
  disposedTui.stop = () => { disposedStopCount += 1; };
  disposedTui.start = () => { disposedStartCount += 1; };
  const disposedBrowser = new FleetBrowser({
    tui: disposedTui,
    theme: fakeTheme(),
    done: () => {},
    sessionId: "session",
    runsDir,
    cwd: dir,
    editorCommand: `${process.execPath} -e setTimeout(process.exit,50)`,
  });
  disposedBrowser.modal = { viewer: new (await jiti.import(join(here, "..", "artifact-viewer.mjs"))).ArtifactViewer(artifact), rows: [], error: null, atEnd: false, hist: [], gen: 0 };
  const editing = disposedBrowser._editArtifact();
  const duplicateEdit = disposedBrowser._editArtifact();
  disposedBrowser.dispose();
  await Promise.all([editing, duplicateEdit]);
  assert.equal(disposedStopCount, 1, "concurrent Ctrl+G launches only one editor");
  assert.equal(disposedStartCount, 1, "TUI still restarts if Fleet closes while the editor is open");
  assert.equal(disposedTui.terminal.writes.at(-1), SGR_MOUSE_DISABLE, "disposed Fleet does not re-enable mouse reporting after editor exit");
} finally {
  if (oldVisual === undefined) delete process.env.VISUAL; else process.env.VISUAL = oldVisual;
  if (oldEditor === undefined) delete process.env.EDITOR; else process.env.EDITOR = oldEditor;
  rmSync(dir, { recursive: true, force: true });
}

console.log("PASS: Fleet mouse routing, lifecycle, editor resolution and handoff");
