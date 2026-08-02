# @evansdai/pi-fleet

Source-agnostic fleet roster for [Pi](https://github.com/earendil-works/pi-mono):
browse subagent run transcripts from any producer that writes `FleetRunRecord`
v2 records to disk.

This package owns **only the consumer**:

- `index.ts` — Pi extension registering the `/fleet` command: an **in-process,
  full-screen inspector** (`ctx.ui.custom()`, non-overlay) with a roster pane
  (this session's runs) + a formatted transcript pane (active branch, live
  follow, resource-pausing scroll-away, paged full-output artifacts).
- `bin/pi-fleet` — **legacy/debug** roster CLI (POSIX sh + fzf + less): kept
  during rollout as a fallback; v2-tolerant, skips starting-state rows.
- `bin/view-session.mjs` — **legacy/debug** ANSI renderer for a Pi v3 session
  JSONL (used by the CLI).
- `fleet-record-v1.mjs` / `fleet-record-v2.mjs` — the versioned, closed
  `FleetRunRecord` contracts; v2 adds `parentSessionId` and nullable
  `sessionFile`. `classifyFleetRecord()` is the single classification policy
  shared by the UI and the legacy CLI.
- `session-index.mjs` — strict incremental JSONL tail parser (byte-offset
  commits, visible parse errors, identity-change resets).
- `display-units.mjs` / `unit-renderer.mjs` — per-display-unit lazy rendering
  with a byte-bounded LRU (tool call + paired result = one unit).
- `artifact-viewer.mjs` — paged `fullOutputPath` viewer (bounded by viewport,
  not artifact size).
- `fleet-browser.mjs` — the FleetBrowser component (roster/detail/modal,
  watcher pipeline, pause semantics, mouse-wheel navigation, configurable
  external-editor artifact handoff, dispose hygiene).

It contains **no producer logic** and **no upstream subagent/Trellis execution
engine code**. Producers (pi-subagents, Trellis, or any future adapter) only
write conforming records under the runs directory.

## Record contract (v2)

Producers write one JSON record per run to
`$PI_FLEET_RUNS_DIR/<source>/<id>.json` (default `~/.pi/fleet/runs`).

Required fields: `version: 2`, `source`, `id`, `agent`, `status`, `startedAt`,
`finishedAt`, `prompt`, `error`, `parentSessionId`. `sessionFile` is **nullable**.

```jsonc
{
  "version": 2,                 // required
  "source": "pi-subagents",     // == directory name
  "id": "<stable-id>",
  "agent": "Explore",
  "status": "running",          // running|succeeded|failed|cancelled
  "startedAt": 1722300000000,
  "finishedAt": null,
  "prompt": "<label>",
  "sessionFile": null,          // NULLABLE: null until the child JSONL is derivable
  "error": null,
  "parentSessionId": "<invoking-primary-session-uuid>"  // required, non-empty
}
```

| status | `finishedAt` | `error` |
|---|---|---|
| `running` | `null` | `null` |
| `succeeded` | required | `null` |
| `failed` | required | non-empty string |
| `cancelled` | required | non-empty diagnostic |

- `parentSessionId` is the invoking primary Pi session UUID
  (`ctx.sessionManager.getSessionId()` at spawn). `/fleet` lists **only** v2
  records whose `parentSessionId` equals the invoking session id.
- `sessionFile: null` while running renders as the explicit **starting** state
  in the UI; terminal records with `sessionFile: null` stay visible with their
  diagnostic.
- v1 and unversioned legacy records stay on disk and are **excluded** from
  `/fleet` (they cannot be safely attributed to a session). The legacy CLI
  still reads them; v2 is a superset of what it reads.
- Writes are atomic (temp + rename). `id` is fixed at creation; only
  `status`/`finishedAt`/`error`/`sessionFile` change between rewrites.

## Storage boundary

Fleet renders every message stored on the selected run's active ancestry path
(pre-compaction history included, abandoned branches excluded, retained-tail
entries not duplicated) plus readable `fullOutputPath` artifacts. It **cannot
recover bytes that Pi or the originating tool never persisted** — that
boundary is stated in the UI footer/help text. Missing, unreadable, replaced,
or stale artifacts produce visible errors, never silent fallbacks.

## UI

- `Tab` switches pane focus; `↑↓`/`j`/`k` or the mouse wheel changes roster
  selection; `PgUp`/`PgDn`, `↑↓`, or the mouse wheel scrolls detail; `End`
  follows (drains pending updates); `e`/`Enter` expands/collapses the anchored
  unit; `o` opens a `fullOutputPath` artifact (paged viewer), where the mouse
  wheel scrolls and `Ctrl+G` edits the original artifact with Pi's configured
  `externalEditor` (`$VISUAL`, `$EDITOR`, then `nvim` are fallbacks); `r` forces
  a refresh; `q`/`Esc` closes.
- Live follow pauses when you scroll away (no session reads happen — a bounded
  "N updates pending" state is kept); `End` resumes and drains; `r` forces.
- Expensive blocks (tool arguments/results, thinking, compaction/branch
  detail) render collapsed by default; expansion is local.

## Dependencies

- **Pi** (resolves the `pi` bin on `$PATH` to locate the session SDK + TUI).
  Tested host: **Pi 0.83.0 / session v3**.
- **fzf** and **less** for the legacy/debug roster CLI only.
- **node** (for the renderer, contract validators, and tests).

`PI_FLEET_LAUNCHER` is **removed**: the old external-pane launcher (herdr/tmux
spawn of `bin/pi-fleet`) is no longer the `/fleet` action — the in-process
component is the only launcher. The bin scripts remain as an explicit
legacy/debug path during rollout and are removed in a follow-up after parity
verification.

No npm runtime dependencies, so `pi install` needs no network. To typecheck the
extension entry in a dev checkout, install pinned tooling manually, then typecheck:

```bash
npm i -D typescript@5 @types/node@22 @earendil-works/pi-coding-agent@^0.83.0
npx tsc -p tsconfig.json
```

`npm test` needs only node + bash. The published `package.json` ships zero
dependencies intentionally: declaring devDependencies would make Pi's
`npm install --omit=dev` fetch dev-dep metadata and fail offline installs;
runtime needs none (jiti strips the type-only import; node builtins suffice).

## Install

### Local path (development)

In your Pi settings (`agent/settings.json`), add the local checkout path:

```json
{ "packages": [ "/absolute/path/to/pi-fleet" ] }
```

### Immutable Git source (reproducible)

```json
{ "packages": [ "git:github.com/evansdai/pi-fleet@<40-char-commit-sha>" ] }
```

Pin by exact commit, not a moving branch. The package manifest is at the
repository root (Pi Git package selection is defined at repository roots;
subdirectory selection is not documented and not relied upon).

## Verify

```bash
npm test                      # contract conformance + roster version migration + UI/live/perf gates
npx tsc -p tsconfig.json      # optional: typecheck extension entry (dev tooling installed)
```

## Rollback / removal

Remove the exact configured source (a Git pin is not matched by its package
name):

```bash
pi remove git:github.com/evansdai/pi-fleet@<40-char-commit-sha>
```

That deletes the package and its managed checkout. Because this package owns
only the consumer and writes nothing outside the runs directory it reads,
removal leaves all producers (pi-subagents, Trellis) fully functional; only the
`/fleet` command and roster CLI go away. To revert a promoted pin, restore the
previous exact commit in settings and re-run `pi list` + a startup smoke.
v2 records are forward-compatible with the previous consumer (extra field
ignored, `sessionFile: null` rows skipped).

## Provenance, license, support

MIT licensed. Personal-use-first: public source, immutable install refs, and
documented dependencies make it installable by others, but this is not a
compatibility promise for every OS, shell, terminal, or extension version.
Producers are independently owned and replaceable; this package deliberately
depends on none of them.
