import type { JsonRecord, JsonValue } from "./acp.types.ts";
import { isJsonRecord, recordField, stringField, wireObject } from "./acp-json.policy.ts";
import { isEagerTool, toolNamesOf } from "./acp-mcp-share.policy.ts";
import type { ServerShare } from "./acp-mcp-share.types.ts";

/*
 * A bridged server's dispatcher: the one small tool through which `agy` reaches the server's tools its share does not
 * declare as themselves (`acp-mcp-share.policy.ts`). `call_tool({tool, arguments})` is rewritten into the server's
 * own `tools/call` before it goes to Desktop, so Desktop sees the call it would see from Claude Code. It also reaches a
 * declared tool that `agy` switched off past its budget.
 */

const NAMES_ELLIPSIS = ", …";

function dispatcherWith(dispatcher: string, description: string): JsonRecord {
  return {
    name: dispatcher,
    description,
    inputSchema: {
      type: "object",
      properties: { tool: { type: "string" }, arguments: { type: "object" } },
      required: ["tool"],
    },
  };
}

/** The dispatcher tool, its description naming as many undeclared tools as fit `server.toolBytes`. */
function dispatcherNamed(
  serverName: string,
  server: ServerShare,
  dispatcher: string,
  names: readonly string[],
): JsonRecord {
  const lead = `Calls a ${serverName} tool by name with its arguments; each tool is typed in instructions.md:`;
  let shown = "";
  for (const name of names) {
    let next = name;
    if (shown.length > 0) {
      next = `${shown}, ${name}`;
    }
    if (
      JSON.stringify(dispatcherWith(dispatcher, `${lead} ${next}${NAMES_ELLIPSIS}`)).length > server.toolBytes
    ) {
      return dispatcherWith(dispatcher, `${lead} ${shown}${NAMES_ELLIPSIS}`);
    }
    shown = next;
  }
  return dispatcherWith(dispatcher, `${lead} ${shown}`);
}

/**
 * The dispatcher stays callable if agy trims a server's eager declarations. An empty list needs no dispatcher;
 * a server's own tool of that name keeps its meaning.
 */
function dispatcherToolOf(options: {
  readonly serverName: string;
  readonly server: ServerShare;
  readonly dispatcher: string;
  readonly toolsListResult: JsonRecord;
}): JsonRecord | undefined {
  const names = toolNamesOf(options.toolsListResult);
  if (names.length === 0 || names.includes(options.dispatcher)) {
    return undefined;
  }
  const undeclared = names.filter((name) => !isEagerTool(options.server, name));
  if (undeclared.length > 0) {
    return dispatcherNamed(options.serverName, options.server, options.dispatcher, undeclared);
  }
  return dispatcherNamed(options.serverName, options.server, options.dispatcher, names);
}

function argumentsOf(dispatched: JsonRecord): JsonRecord | undefined {
  const raw = dispatched.arguments;
  if (isJsonRecord(raw)) {
    return raw;
  }
  if (typeof raw === "string") {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (isJsonRecord(parsed)) {
        return parsed;
      }
    } catch (error: unknown) {
      if (error instanceof SyntaxError) {
        return undefined;
      }
      throw error;
    }
    return undefined;
  }
  if (raw !== undefined) {
    return undefined;
  }
  const rest = Object.entries(dispatched).filter(
    (entry): entry is [string, JsonValue] => entry[0] !== "tool" && entry[1] !== undefined,
  );
  return Object.fromEntries(rest);
}

function refusal(message: JsonRecord, text: string): JsonRecord {
  return wireObject([
    ["jsonrpc", "2.0"],
    ["id", message.id],
    ["result", { content: [{ type: "text", text }], isError: true }],
  ]);
}

type Undispatched =
  | { readonly kind: "call"; readonly message: JsonRecord }
  | { readonly kind: "refused"; readonly reply: JsonRecord };

/**
 * `message` as the server's own call when it is a `tools/call` of `dispatcher`; `message` itself for any other. The
 * tool's arguments may come as `arguments`, as a JSON string of them, or beside `tool` itself.
 */
function undispatchedCallOf(message: JsonRecord, dispatcher: string): Undispatched {
  const params = recordField(message, "params");
  if (stringField(message, "method") !== "tools/call" || stringField(params, "name") !== dispatcher) {
    return { kind: "call", message };
  }
  const dispatched = recordField(params, "arguments") ?? {};
  const tool = stringField(dispatched, "tool")?.trim() ?? "";
  if (tool.length === 0 || tool === dispatcher) {
    return {
      kind: "refused",
      reply: refusal(message, `${dispatcher} needs \`tool\`, the name of the tool to call.`),
    };
  }
  const args = argumentsOf(dispatched);
  if (args === undefined) {
    return { kind: "refused", reply: refusal(message, `${dispatcher}'s \`arguments\` must be an object.`) };
  }
  return { kind: "call", message: { ...message, params: { ...params, name: tool, arguments: args } } };
}

export type { Undispatched };
export { dispatcherToolOf, undispatchedCallOf };
