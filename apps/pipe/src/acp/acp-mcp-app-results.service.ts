import type { JsonRecord, JsonValue, ToolCard } from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField, stringField, wireObject } from "./acp-json.policy.ts";
import type { AppResult } from "./acp-mcp-app.types.ts";
import { agyCatalogNameOf } from "./acp-mcp-status.policy.ts";

interface AppCall {
  readonly server: string;
  readonly tool: string;
  readonly input: JsonRecord;
  readonly uri: string;
  readonly id: JsonValue | undefined;
  isCurrent(): boolean;
}

interface AppResults {
  clear(): void;
  open(id: string, card: ToolCard): void;
  begin(call: AppCall): (reply: JsonRecord) => void;
  take(id: string, outcome: { text: string; isError: boolean }): AppResult | undefined;
}

interface Pending {
  readonly call: AppCall;
  readonly faces: Set<string>;
  result?: AppResult | undefined;
}

/** The keys a server gives Claude Code its orders by. */
const CLAUDE_CODE_KEYS = "claude/";

/**
 * The server's `_meta` for the page, without its orders to Claude Code. `agy` follows none of them, and Desktop takes
 * each as followed: on `claude/endTurn` it draws a turn as ended that `agy` works on in.
 */
function pageMetaOf(result: JsonRecord): JsonRecord | undefined {
  const kept = Object.entries(recordField(result, "_meta") ?? {}).filter(
    ([key]) => !key.startsWith(CLAUDE_CODE_KEYS),
  );
  if (kept.length === 0) {
    return undefined;
  }
  return Object.fromEntries(kept);
}

/** The links to the call's own page, as Claude Code lists a result's links. */
function pageLinksOf(content: readonly JsonRecord[], uri: string): JsonRecord[] | undefined {
  const links = content
    .filter((part) => part.type === "resource_link" && part.uri === uri && typeof part.name === "string")
    .map((part) =>
      wireObject([
        ["name", part.name],
        ["uri", uri],
        ["mimeType", stringField(part, "mimeType")],
      ]),
    );
  if (links.length === 0) {
    return undefined;
  }
  return links;
}

/** What the server answered, whole, for the page. The transcript and the card keep what `agy` said the model got. */
function appResultOf(call: AppCall, reply: JsonRecord): AppResult | undefined {
  const result = recordField(reply, "result");
  if (reply.id !== call.id || reply.error !== undefined || result === undefined || result.isError === true) {
    return undefined;
  }
  const content = arrayField(result, "content").filter(isJsonRecord);
  const mcpMeta = wireObject([
    ["structuredContent", recordField(result, "structuredContent")],
    ["_meta", pageMetaOf(result)],
    ["resourceLinks", pageLinksOf(content, call.uri)],
  ]);
  if (Object.keys(mcpMeta).length === 0) {
    return { content };
  }
  return { content, mcpMeta };
}

function matches(call: AppCall, card: ToolCard): boolean {
  const server = agyCatalogNameOf(call.server);
  return (
    (card.mcpServerName === call.server || card.mcpServerName === server) &&
    card.name === `mcp__${server}__${call.tool}` &&
    Bun.deepEquals(card.input, call.input, true)
  );
}

function chooseResult(
  entries: Pending[],
  { text, isError }: { text: string; isError: boolean },
): Pending | undefined {
  const exact = entries.filter((entry) =>
    entry.result?.content.some((part) => part.text === text && text.length > 0),
  );
  let chosen: Pending | undefined;
  if (!isError && entries.length === 1 && entries[0]?.faces.size === 1) {
    [chosen] = entries;
  } else if (!isError && exact.length === 1 && entries.every((entry) => entry.result !== undefined)) {
    [chosen] = exact;
  }
  return chosen;
}

/** ACP and MCP have independent ids. Use the open Desktop invocation, not FIFO or the most recent server reply.
 * Both streams may arrive first. Overlaps with identical inputs need a unique result witness or stay text-only. */
function createAppResults(witness?: (server: string) => (() => void) | undefined): AppResults {
  const confirmations = new Map<string, () => void>();
  const cards = new Map<string, ToolCard>();
  const pending = new Set<Pending>();
  return {
    clear(): void {
      cards.clear();
      confirmations.clear();
      pending.clear();
    },
    open(id: string, card: ToolCard): void {
      if (card.mcpServerName === undefined) {
        return;
      }
      cards.set(id, card);
      const confirm = witness?.(card.mcpServerName);
      if (confirm !== undefined) {
        confirmations.set(id, confirm);
      }
      for (const entry of pending) {
        if (matches(entry.call, card)) {
          entry.faces.add(id);
        }
      }
    },
    begin(call: AppCall): (reply: JsonRecord) => void {
      const faces = new Set([...cards].filter(([, card]) => matches(call, card)).map(([id]) => id));
      const entry: Pending = { call, faces };
      pending.add(entry);
      return (reply: JsonRecord): void => {
        if (pending.has(entry)) {
          entry.result = appResultOf(call, reply);
        }
      };
    },
    take(id: string, outcome: { text: string; isError: boolean }): AppResult | undefined {
      if (!cards.delete(id)) {
        return undefined;
      }
      const confirm = confirmations.get(id);
      confirmations.delete(id);
      if (!outcome.isError) {
        confirm?.();
      }
      const entries = [...pending].filter((entry) => entry.faces.has(id));
      const chosen = chooseResult(entries, outcome);
      for (const entry of entries) {
        entry.faces.delete(id);
        if (chosen === undefined || chosen === entry || entry.faces.size === 0) {
          pending.delete(entry);
        }
      }
      if (chosen?.call.isCurrent() !== true) {
        return undefined;
      }
      return chosen.result;
    },
  };
}

export type { AppResults };
export { createAppResults };
