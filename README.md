# @evansdai/pi-fleet

Source-agnostic fleet roster for [Pi](https://github.com/earendil-works/pi-mono):
browse subagent run transcripts from any producer that writes `FleetRunRecord`
v1 records to disk.

This package owns **only the consumer**:

- `pi-fleet` — roster CLI (POSIX sh + fzf + less): scans run records, lists
  them, opens the selected transcript.
- `bin/view-session.mjs` — renders a Pi v3 session JSONL to ANSI stdout.
- `fleet-record-v1.mjs` — the versioned, closed `FleetRunRecord` v1 contract
  (validator + atomic writer) that producers write and this roster reads.
- `index.ts` — Pi extension registering the `/fleet` command (opens the roster
  in a side pane).

It contains **no producer logic** and **no upstream subagent/Trellis execution
engine code**. Producers (pi-subagents, Trellis, or any future adapter) only
write conforming records under the runs directory.

## Record contract

Producers write one JSON record per run to
`$PI_FLEET_RUNS_DIR/<source>/<id>.json` (default `~/.pi/fleet/runs`).

Required fields: `version: 1`, `source`, `id`, `agent`, `status`, `startedAt`,
`finishedAt`, `prompt`, `sessionFile`, `error`.

| status | `finishedAt` | `error` |
|---|---|---|
| `running` | `null` | `null` |
| `succeeded` | required | `null` |
| `failed` | required | non-empty string |
| `cancelled` | required | non-empty diagnostic |

`sessionFile` is required and non-empty: the roster cannot open a run without a
transcript path. A producer must not publish a record until the session file
path is known. Records without an explicit `version` are read as legacy v1
during migration; new producers must emit `version: 1`.

See `fleet-record-v1.mjs` for the canonical validator and `test/` for
conformance fixtures (running, succeeded, failed, cancelled, invalid, partial,
and atomic-replacement cases).

## Dependencies

- **Pi** (resolves the `pi` bin on `$PATH` to locate the session SDK). Tested
  host: **Pi 0.83.0 / session v3**. Re-run the renderer smoke before declaring
  support for another Pi release.
- **fzf** and **less** for the interactive roster.
- **node** (for the renderer and contract validator).
- Optional: **herdr** or **tmux** for the side-pane launcher; otherwise `/fleet`
  prints the resolved roster script path. Launcher selection is configurable via
  the `PI_FLEET_LAUNCHER` env var (`auto` (default: probe `HERDR_ENV` then `TMUX`)
  | `herdr` | `tmux` | `notify`); set it in pi-config to keep personal launcher
  policy out of this package.

No npm runtime dependencies, so `pi install` needs no network. To typecheck the
extension entry in a dev checkout, install pinned tooling manually, then typecheck:

  npm i -D typescript@5 @types/node@22 @earendil-works/pi-coding-agent@^0.83.0
  npx tsc -p tsconfig.json

# Verified 2026-07-31 on Pi 0.83.0 (typescript 5.x): "No errors found".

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
npm test                      # contract conformance + roster version migration
npx tsc -p tsconfig.json      # optional: typecheck extension entry (dev tooling installed)
```

## Rollback / removal

Remove the exact configured source (a Git pin is not matched by its package
name):

  pi remove git:github.com/evansdai/pi-fleet@<40-char-commit-sha>

That deletes the package and its managed checkout. Because this package owns
only the consumer and writes nothing outside the runs directory it reads,
removal leaves all producers (pi-subagents, Trellis) fully functional; only the
`/fleet` command and roster CLI go away. To revert a promoted pin, restore the
previous exact commit in settings and re-run `pi list` + a startup smoke.

## Provenance, license, support

MIT licensed. Personal-use-first: public source, immutable install refs, and
documented dependencies make it installable by others, but this is not a
compatibility promise for every OS, shell, terminal, or extension version.
Producers are independently owned and replaceable; this package deliberately
depends on none of them.