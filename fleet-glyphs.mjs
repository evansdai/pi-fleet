// fleet-glyphs.mjs — the status→glyph map, owned in exactly one place.
// Used by the legacy `bin/pi-fleet` roster (via env-injected import) and the
// in-process FleetBrowser. Coverage-verified glyphs only (see pi-subagents
// src/ui/glyphs.ts for the measurement rationale).
export const STATUS_GLYPHS = {
  running: "●",
  succeeded: "✓",
  failed: "✗",
  cancelled: "■",
};

/** Map a record status to its roster glyph; unknown statuses render as "?". */
export function statusGlyph(status) {
  return STATUS_GLYPHS[status] ?? "?";
}
