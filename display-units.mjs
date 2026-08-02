// display-units.mjs — normalize the active-branch projection into immutable
// display units. A tool round (assistant message with toolCall content + its
// paired toolResult entries) is ONE unit so local expansion/invalidation is
// possible. Pure module (no pi imports).
//
// Unit kinds: user, assistant, toolRound, bashExecution, compaction,
// branchSummary, customMessage, metadata (unknown entry types — visible, not
// silently masked).

const EXPENSIVE_KINDS = new Set(["toolRound", "bashExecution", "compaction", "branchSummary"]);

/** Extract the tool-result text of a message (mirrors pi's getTextOutput). */
export function textOf(content) {
  if (typeof content === "string") return content;
  return (content ?? [])
    .map((c) => (c?.type === "text" ? c.text : c?.type === "image" ? "[image]" : ""))
    .join("");
}

/** fullOutputPath a unit can open (bashExecution field or toolResult details). */
export function fullOutputPathOf(message) {
  if (message?.fullOutputPath) return message.fullOutputPath;
  const details = message?.details;
  if (details && typeof details === "object" && typeof details.fullOutputPath === "string" && details.fullOutputPath) {
    return details.fullOutputPath;
  }
  return undefined;
}

/**
 * Build display units from a projected branch (`{entry, meta}[]` root→leaf).
 * Tool rounds: an assistant message containing toolCall content blocks is
 * merged with the toolResult entries that follow it (paired by toolCallId).
 * Any message kinds without display are skipped; unknown entry types become
 * visible `metadata` units (never silently masked).
 *
 * `expandDefault` controls the initial expansion of expensive kinds
 * (collapsed by default per the resource design).
 */
export function buildDisplayUnits(projected, { expandDefault = false } = {}) {
  const units = [];
  let openRound = null; // {assistantEntry, toolCallIds:Set, resultEntries:[]}

  const flushRound = () => {
    if (openRound) {
      const { assistantEntry, resultEntries, lastMeta } = openRound;
      units.push({
        id: `round:${assistantEntry.entry.id}`,
        kind: "toolRound",
        entryIds: [assistantEntry.entry.id, ...resultEntries.map((r) => r.entry.id)],
        assistant: assistantEntry.entry,
        results: resultEntries,
        revision: lastMeta?.end ?? assistantEntry.meta?.end ?? 0,
        expanded: false, // tool rounds: collapsed by default (resource design)
      });
      openRound = null;
    }
  };

  for (const { entry, meta } of projected) {
    if (entry.type !== "message") {
      switch (entry.type) {
        case "compaction": {
          // retainedTail content is already reachable as the real entries on
          // the active path — never materialize it as duplicate units.
          const { retainedTail: _omit, ...compactEntry } = entry;
          units.push({
            id: `compaction:${entry.id}`,
            kind: "compaction",
            entryIds: [entry.id],
            entry: compactEntry,
            revision: meta?.end ?? 0,
            expanded: expandDefault,
          });
          break;
        }
        case "branch_summary":
          units.push({
            id: `branch:${entry.id}`,
            kind: "branchSummary",
            entryIds: [entry.id],
            entry,
            revision: meta?.end ?? 0,
            expanded: expandDefault,
          });
          break;
        case "custom_message":
          units.push({
            id: `custom:${entry.id}`,
            kind: "customMessage",
            entryIds: [entry.id],
            entry,
            revision: meta?.end ?? 0,
            expanded: true,
          });
          break;
        case "session":
        case "model_change":
        case "thinking_level_change":
        case "label":
        case "session_info":
        case "custom":
          break; // metadata / non-display entries — not transcript content
        default:
          // Unknown entry type from a future pi version: show, don't mask.
          units.push({
            id: `meta:${entry.id}`,
            kind: "metadata",
            entryIds: [entry.id],
            entry,
            revision: meta?.end ?? 0,
            expanded: true,
          });
      }
      continue;
    }

    const message = entry.message;
    if (!message || typeof message.role !== "string") {
      flushRound();
      units.push({
        id: `meta:${entry.id}`,
        kind: "metadata",
        entryIds: [entry.id],
        entry,
        revision: meta?.end ?? 0,
        expanded: true,
      });
      continue;
    }
    const role = message.role;

    if (role === "assistant") {
      const hasToolCalls = Array.isArray(message.content) && message.content.some((c) => c?.type === "toolCall");
      const hasThinking = Array.isArray(message.content) && message.content.some((c) => c?.type === "thinking");
      if (hasToolCalls) {
        flushRound();
        const toolCallIds = new Set(
          message.content.filter((c) => c?.type === "toolCall").map((c) => c.id).filter(Boolean),
        );
        openRound = { assistantEntry: { entry, meta }, toolCallIds, resultEntries: [], message };
      } else {
        flushRound();
        units.push({
          id: `msg:${entry.id}`,
          kind: "assistant",
          entryIds: [entry.id],
          entry,
          revision: meta?.end ?? 0,
          // Thinking blocks are expensive to render: collapsed by default,
          // local expansion keeps them reachable (resource design).
          expanded: !hasThinking,
        });
      }
      continue;
    }

    if (role === "toolResult") {
      if (openRound && openRound.toolCallIds.has(message.toolCallId)) {
        openRound.resultEntries.push({ entry, meta });
        // The round's revision follows its newest member: an appended result
        // bumps only this unit's revision (immutable units keep their cache).
        openRound.lastMeta = meta;
        continue;
      }
      flushRound();
      // Orphan result (no matching call on the path): render visibly.
      units.push({
        id: `msg:${entry.id}`,
        kind: "toolResult",
        entryIds: [entry.id],
        entry,
        revision: meta?.end ?? 0,
        expanded: true,
      });
      continue;
    }

    flushRound();
    if (role === "user") {
      units.push({
        id: `msg:${entry.id}`,
        kind: "user",
        entryIds: [entry.id],
        entry,
        revision: meta?.end ?? 0,
        expanded: true,
      });
    } else if (role === "bashExecution") {
      units.push({
        id: `msg:${entry.id}`,
        kind: "bashExecution",
        entryIds: [entry.id],
        entry,
        revision: meta?.end ?? 0,
        expanded: expandDefault,
      });
    } else if (role === "custom") {
      units.push({
        id: `msg:${entry.id}`,
        kind: "customMessage",
        entryIds: [entry.id],
        entry,
        revision: meta?.end ?? 0,
        expanded: true,
      });
    } else if (role === "compactionSummary" || role === "branchSummary") {
      // Session-message variants of compaction/branch summaries.
      const kind = role === "compactionSummary" ? "compaction" : "branchSummary";
      // Strip retainedTail: its content is already reachable as the real
      // entries on the active path — never materialize duplicate units.
      const { retainedTail: _omit, ...summaryEntry } = entry;
      units.push({
        id: `msg:${entry.id}`,
        kind,
        entryIds: [entry.id],
        entry: summaryEntry,
        revision: meta?.end ?? 0,
        expanded: expandDefault,
      });
    } else {
      units.push({
        id: `msg:${entry.id}`,
        kind: "metadata",
        entryIds: [entry.id],
        entry,
        revision: meta?.end ?? 0,
        expanded: true,
      });
    }
  }
  flushRound();
  return units;
}
