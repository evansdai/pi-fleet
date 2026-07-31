// @evansdai/pi-fleet — source-agnostic fleet roster extension.
//
// Registers the `/fleet` command, which opens the `pi-fleet` roster CLI in a
// side pane (herdr split, tmux split, or a guidance notify). The roster scans
// on-disk FleetRunRecord v1 records from any producer (pi-subagents, trellis,
// ...) under $PI_FLEET_RUNS_DIR (default ~/.pi/fleet/runs) and opens the
// selected transcript with view-session.mjs.
//
// This package owns ONLY the consumer: the roster CLI, the renderer, and the
// versioned record contract. It contains no producer logic and no upstream
// subagent/trellis execution engine code. Personal pane/keybinding policy
// (e.g. ctrl+s) stays in the deployment config; only the `/fleet` command
// lives here.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { spawn, spawnSync } from "node:child_process";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PI_FLEET = join(__dirname, "bin", "pi-fleet");

interface FleetCtx {
  mode?: string;
  ui?: {
    notify?: (msg: string, type?: "info" | "warning" | "error") => void;
  };
}

/**
 * Open the `pi-fleet` roster in a side pane. Terminal-agnostic: prefers a
 * herdr split, falls back to tmux, then to a guidance notify.
 */
async function openFleetPane(ctx: FleetCtx): Promise<void> {
  if (ctx.mode !== "tui") {
    ctx.ui?.notify?.("/fleet is available in interactive mode", "warning");
    return;
  }
  if (process.env.HERDR_ENV) {
    const split = spawnSync("herdr", ["pane", "split", "--current", "--direction", "right", "--no-focus"], {
      encoding: "utf8",
    });
    if (split.status !== 0) {
      ctx.ui?.notify?.(`herdr pane split failed: ${split.stderr || split.stdout}`, "error");
      return;
    }
    let paneId: string | undefined;
    try {
      const out = JSON.parse(split.stdout);
      paneId =
        out?.result?.pane?.pane_id ??
        out?.result?.pane?.id ??
        out?.pane?.pane_id ??
        out?.pane?.id ??
        out?.pane_id ??
        out?.id ??
        (Array.isArray(out?.result) ? out.result[0]?.pane_id : undefined);
    } catch {
      /* fall through */
    }
    if (!paneId) {
      ctx.ui?.notify?.("Could not parse new pane id from `herdr pane split` output.", "error");
      return;
    }
    spawn("herdr", ["pane", "run", paneId, PI_FLEET], { stdio: "ignore", detached: true }).unref();
    ctx.ui?.notify?.("Opened fleet roster in a side pane.", "info");
  } else if (process.env.TMUX) {
    spawn("tmux", ["split-window", "-h", PI_FLEET], { stdio: "ignore", detached: true }).unref();
    ctx.ui?.notify?.("Opened fleet roster in a tmux side pane.", "info");
  } else {
    ctx.ui?.notify?.("Run `pi-fleet` in a new terminal pane to browse fleet transcripts.", "info");
  }
}

export default async function (pi: ExtensionAPI): Promise<void> {
  pi.registerCommand?.("fleet", {
    description: "Browse fleet subagent transcripts in a side pane (pi-fleet).",
    handler: async (_args: string, ctx: FleetCtx) => openFleetPane(ctx),
  });
}