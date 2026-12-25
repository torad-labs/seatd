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

/** Claude's message content is for the model. The structured payload travels beside it, not inside it. */
function appResultOf(call: AppCall, reply: JsonRecord): AppResult | undefined {
  const result = recordField(reply, "result");
  if (reply.id !== call.id || reply.error !== undefined || result === undefined || result.isError === true) {
    return undefined;
  }
  const links: JsonRecord[] = [];
  const content: JsonRecord[] = [];
  for (const part of arrayField(result, "content").filter(isJsonRecord)) {
    if (part.type === "text" && typeof part.text === "string") {
      content.push({ type: "text", text: part.text });
    }
    if (part.type === "resource_link" && part.uri === call.uri && typeof part.name === "string") {
      links.push(
        wireObject([
          ["name", part.name],
          ["uri", call.uri],
          ["mimeType", stringField(part, "mimeType")],
        ]),
      );
      content.push({ type: "text", text: `[Resource link: ${part.name}] ${call.uri}` });
    }
  }
  const structuredContent = recordField(result, "structuredContent");
  if (structuredContent === undefined && links.length === 0) {
    return undefined;
  }
  let resourceLinks: JsonRecord[] | undefined;
  if (links.length > 0) {
    resourceLinks = links;
  }
  return {
    content,
    mcpMeta: wireObject([
      ["structuredContent", structuredContent],
      ["resourceLinks", resourceLinks],
    ]),
  };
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
function createAppResults(): AppResults {
  const cards = new Map<string, ToolCard>();
  const pending = new Set<Pending>();
  return {
    clear(): void {
      cards.clear();
      pending.clear();
    },
    open(id: string, card: ToolCard): void {
      if (card.mcpServerName === undefined) {
        return;
      }
      cards.set(id, card);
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
      const entries = [...pending].filter((entry) => entry.faces.has(id));
      const chosen = chooseResult(entries, outcome);
      for (const entry of entries) {
        entry.faces.delete(id);
        if (chosen === undefined || chosen === entry || entry.faces.size === 0) {
          pending.delete(entry);
        }
      }
      if (chosen?.result === undefined || !chosen.call.isCurrent()) {
        return undefined;
      }
      const { content, mcpMeta } = chosen.result;
      if (content.length > 0) {
        return chosen.result;
      }
      // What the model was told stands in for content the app gave none of.
      return { content: [{ type: "text", text: outcome.text }], mcpMeta };
    },
  };
}

export type { AppResults };
export { createAppResults };
