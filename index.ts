// @evansdai/pi-fleet — source-agnostic fleet roster extension.
//
// Registers the `/fleet` command, which opens the in-process FleetBrowser: a
// full-screen, non-overlay `ctx.ui.custom()` component (roster pane + detail
// pane) that lists ONLY v2 run records whose `parentSessionId` equals the
// invoking Pi session id, and renders the selected run's formatted session
// transcript (active branch, pre-compaction history included) with live
// follow, resource-pausing scroll-away, and a paged full-output artifact
// viewer. See design.md for the v2 record contract and rendering resource
// contracts.
//
// The old external-pane launcher (herdr/tmux spawn of bin/pi-fleet) is
// REMOVED as the command action: the bin scripts remain as an explicit
// legacy/debug path during rollout, but `/fleet` no longer launches them.
// The `PI_FLEET_LAUNCHER` env override is therefore removed as well — the
// in-process component is the only launcher now.
//
// This package owns ONLY the consumer: the in-process UI, the legacy roster
// CLI, the renderer, and the versioned record contract. It contains no
// producer logic and no upstream subagent/trellis execution engine code.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { homedir } from "node:os";
import { join } from "node:path";
import { FleetBrowser } from "./fleet-browser.mjs";

type CustomFactory = (
  tui: unknown,
  theme: unknown,
  keybindings: unknown,
  done: (result?: unknown) => void,
) => unknown;

interface FleetCtx {
  mode?: string;
  ui?: {
    notify?: (msg: string, type?: "info" | "warning" | "error") => void;
    custom?: (factory: CustomFactory, options?: unknown) => Promise<unknown>;
  };
  sessionManager?: {
    getSessionId?: () => string;
    getCwd?: () => string;
  };
}

/** Fleet runs root: $PI_FLEET_RUNS_DIR (test override) else ~/.pi/fleet/runs. */
function fleetRunsRoot(): string {
  return process.env.PI_FLEET_RUNS_DIR || join(homedir(), ".pi", "fleet", "runs");
}

/** Open the in-process FleetBrowser scoped to the invoking session. */
async function openFleet(ctx: FleetCtx): Promise<void> {
  if (ctx.mode !== "tui") {
    ctx.ui?.notify?.("/fleet is available in interactive mode", "warning");
    return;
  }
  const sessionId = ctx.sessionManager?.getSessionId?.();
  if (!sessionId) {
    ctx.ui?.notify?.("Cannot scope /fleet: no session id available.", "error");
    return;
  }
  const cwd = ctx.sessionManager?.getCwd?.() ?? process.cwd();
  await ctx.ui?.custom?.((tui, theme, _keybindings, done) => {
    const browser = new FleetBrowser({
      tui,
      theme,
      done,
      sessionId,
      runsDir: fleetRunsRoot(),
      cwd,
    });
    return browser;
  });
}

export default async function (pi: ExtensionAPI): Promise<void> {
  // Non-optional: fail loudly on a host whose Pi lacks registerCommand instead
  // of silently registering nothing.
  pi.registerCommand("fleet", {
    description: "Browse this session's subagent runs (in-process inspector).",
    handler: async (_args: string, ctx: FleetCtx) => openFleet(ctx),
  });
  // Ctrl+S opens /fleet too (the trellis ext used to own this shortcut for the
  // external-pane launcher; with the in-process inspector the /fleet owner
  // registers it — trellis-pi-ext dropped its copy).
  pi.registerShortcut?.("ctrl+s", {
    description: "Open /fleet (in-process session log inspector)",
    handler: async (ctx: FleetCtx) => openFleet(ctx),
  });
}
