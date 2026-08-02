// unit-renderer.mjs — per-display-unit lazy rendering with a byte-bounded LRU.
//
// Adapts the proven pi-subagents standard-component mapping (component tree,
// tool-result pairing by ID) instead of a new ANSI formatter. Each display
// unit owns a lazily-constructed Pi component tree; rendered lines are cached
// keyed by (unit id, unit revision, width, theme revision, local expansion) —
// NEVER the global session version, so an append preserves every immutable
// historical unit cache and expanding one unit invalidates only that unit.
//
// LRU eviction is weighted by rendered string bytes (~4 MiB ceiling), drops
// only derived components/lines, and keeps canonical metadata in the index —
// every byte stays reachable by re-rendering.
//
// Imports pi packages; tests load this module through pi's jiti with the
// extension aliases (see test/pi-loader.mjs).

import {
  AssistantMessageComponent,
  BashExecutionComponent,
  BranchSummaryMessageComponent,
  CompactionSummaryMessageComponent,
  CustomMessageComponent,
  getMarkdownTheme,
  parseSkillBlock,
  SkillInvocationMessageComponent,
  ToolExecutionComponent,
  UserMessageComponent,
} from "@earendil-works/pi-coding-agent";
import { Container, Spacer, Text, truncateToWidth } from "@earendil-works/pi-tui";
import { textOf } from "./display-units.mjs";

export const RENDER_CACHE_MAX_BYTES = 4 * 1024 * 1024;

const bytesOfLines = (lines) => {
  let bytes = 0;
  for (const line of lines) bytes += line.length;
  return bytes;
};

/** Merge a `compaction` / `branch_summary` JSONL entry into the message
 *  shape Pi's summary components expect. */
export function summaryMessageFor(entry) {
  if (entry.type === "compaction") {
    return {
      role: "compactionSummary",
      summary: entry.summary ?? "",
      tokensBefore: typeof entry.tokensBefore === "number" ? entry.tokensBefore : 0,
      timestamp: entry.timestamp,
    };
  }
  if (entry.type === "branch_summary") {
    return { role: "branchSummary", summary: entry.summary ?? "", fromId: entry.fromId ?? "", timestamp: entry.timestamp };
  }
  return entry.message;
}

export class UnitRenderer {
  constructor(options = {}) {
    this.tui = options.tui;
    this.theme = options.theme;
    this.cwd = options.cwd ?? process.cwd();
    this.markdownTheme = options.markdownTheme ?? getMarkdownTheme();
    this.getToolDefinition = options.getToolDefinition ?? (() => undefined);
    this.maxCacheBytes = options.maxCacheBytes ?? RENDER_CACHE_MAX_BYTES;
    this.cache = new Map(); // key -> { lines, bytes, components }
    this.cacheBytes = 0;
    this.disposed = false;
  }

  /** Render one unit to styled lines at `width`. `expanded` is the local
   *  expansion override; `themeRevision` is bumped by the browser on
   *  `invalidate()`. Cached per (unit revision, width, theme, expansion). */
  renderUnit(unit, width, { expanded = false, themeRevision = 0 } = {}) {
    if (this.disposed) return [];
    const key = `${unit.id}\u0000${unit.revision}\u0000${width}\u0000${themeRevision}\u0000${expanded ? 1 : 0}`;
    const hit = this.cache.get(key);
    if (hit) {
      // refresh recency
      this.cache.delete(key);
      this.cache.set(key, hit);
      return hit.lines;
    }
    const lines = this.renderUnitUncached(unit, width, expanded);
    const entry = { lines, bytes: bytesOfLines(lines), components: this.lastComponents };
    this.cache.set(key, entry);
    this.cacheBytes += entry.bytes;
    this.evict();
    return lines;
  }

  /** Forget all rendered/component caches (theme or width domain). Parsed
   *  state in the session index survives — only render products drop. */
  invalidateAll() {
    this.cache.clear();
    this.cacheBytes = 0;
  }

  /** Stop component timers and drop caches. */
  dispose() {
    this.disposed = true;
    // BashExecutionComponent loaders run an 80ms spinner interval until
    // setComplete(); stop every component tree we still hold.
    for (const { components } of this.cache.values()) this.disposeComponents(components);
    this.cache.clear();
    this.cacheBytes = 0;
  }

  // ---- private ----

  disposeComponents(components) {
    for (const component of components ?? []) {
      try {
        component?.dispose?.();
      } catch {
        /* ignore */
      }
      if (component?.loader) {
        try {
          component.loader.stop();
        } catch {
          /* ignore */
        }
      }
    }
  }

  evict() {
    while (this.cacheBytes > this.maxCacheBytes && this.cache.size > 1) {
      const oldestKey = this.cache.keys().next().value;
      const oldest = this.cache.get(oldestKey);
      this.disposeComponents(oldest.components);
      this.cacheBytes -= oldest.bytes;
      this.cache.delete(oldestKey);
    }
  }

  buildTree(unit, expanded) {
    const { theme } = this;
    const container = new Container();
    this.lastComponents = [];
    switch (unit.kind) {
      case "user": {
        const text = textOf(unit.entry.message?.content);
        if (!text) return container;
        container.addChild(new Spacer(1));
        const skillBlock = parseSkillBlock(text);
        if (!skillBlock) {
          const user = new UserMessageComponent(text, this.markdownTheme);
          container.addChild(user);
          this.lastComponents.push(user);
        } else {
          const skill = new SkillInvocationMessageComponent(skillBlock, this.markdownTheme);
          skill.setExpanded(true);
          container.addChild(skill);
          this.lastComponents.push(skill);
          if (skillBlock.userMessage) {
            const rest = new UserMessageComponent(skillBlock.userMessage, this.markdownTheme);
            container.addChild(new Spacer(1));
            container.addChild(rest);
            this.lastComponents.push(rest);
          }
        }
        return container;
      }
      case "assistant": {
        const component = new AssistantMessageComponent(unit.entry.message, !expanded, this.markdownTheme);
        container.addChild(new Spacer(1));
        container.addChild(component);
        this.lastComponents.push(component);
        return container;
      }
      case "toolRound": {
        const assistant = unit.assistant.message;
        const assistantComponent = new AssistantMessageComponent(assistant, !expanded, this.markdownTheme);
        container.addChild(new Spacer(1));
        container.addChild(assistantComponent);
        this.lastComponents.push(assistantComponent);
        const tools = new Map();
        for (const content of assistant.content ?? []) {
          if (content.type !== "toolCall") continue;
          const tool = new ToolExecutionComponent(
            content.name,
            content.id,
            content.arguments,
            { showImages: false }, // no hidden image conversion
            this.getToolDefinition(content.name),
            this.tui,
            this.cwd,
          );
          tool.setExpanded(expanded);
          container.addChild(tool);
          tools.set(content.id, tool);
          this.lastComponents.push(tool);
        }
        for (const result of unit.results) {
          const tool = tools.get(result.entry.message?.toolCallId);
          if (tool) tool.updateResult(result.entry.message);
        }
        return container;
      }
      case "toolResult": {
        const message = unit.entry.message;
        const text = textOf(message?.content);
        const label = theme.fg("toolTitle", theme.bold(message?.toolName ?? "tool")) + theme.fg("dim", " (result without matching call)");
        container.addChild(new Text(`${label}\n${text}`, 0, 0));
        return container;
      }
      case "bashExecution": {
        const message = unit.entry.message;
        const bash = new BashExecutionComponent(message?.command ?? "", this.tui, message?.excludeFromContext);
        if (message?.output) bash.appendOutput(message.output);
        bash.setComplete(message?.exitCode, message?.cancelled, undefined, message?.fullOutputPath);
        bash.setExpanded(expanded);
        container.addChild(bash);
        this.lastComponents.push(bash);
        return container;
      }
      case "compaction": {
        const message = summaryMessageFor(unit.entry);
        const summary = new CompactionSummaryMessageComponent(message, this.markdownTheme);
        summary.setExpanded(expanded);
        container.addChild(summary);
        this.lastComponents.push(summary);
        return container;
      }
      case "branchSummary": {
        const message = summaryMessageFor(unit.entry);
        const summary = new BranchSummaryMessageComponent(message, this.markdownTheme);
        summary.setExpanded(expanded);
        container.addChild(summary);
        this.lastComponents.push(summary);
        return container;
      }
      case "customMessage": {
        const message = unit.entry.message ?? unit.entry;
        const custom = new CustomMessageComponent(message, undefined, this.markdownTheme, 1);
        container.addChild(custom);
        this.lastComponents.push(custom);
        return container;
      }
      case "metadata": {
        const entry = unit.entry;
        const label = theme.fg("dim", `[${entry.type ?? "unknown"} entry] ${entry.id ?? ""}`);
        const text = typeof entry.summary === "string" ? `\n${entry.summary}` : "";
        container.addChild(new Text(label + text, 0, 0));
        return container;
      }
      default:
        return container;
    }
  }

  renderUnitUncached(unit, width, expanded) {
    this.lastComponents = [];
    const tree = this.buildTree(unit, expanded);
    const lines = tree.render(Math.max(4, width));
    return lines.map((line) => truncateToWidth(line, width));
  }
}
