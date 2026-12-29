import type { JsonRecord } from "./acp.types.ts";
import {
  byName,
  canonicalJsonOf,
  compareText,
  isJsonRecord,
  recordField,
  stringField,
} from "./acp-json.policy.ts";
import { agyCatalogNameOf } from "./acp-mcp-status.policy.ts";

/*
 * The brief of a Desktop `agy` session: the one text that tells the agent what a Claude session in Claude Desktop
 * is told, built from Desktop's own material with nothing shortened. Desktop's system prompt is given whole; each MCP
 * server's `instructions` are given whole; a tool Desktop marks as always loaded (`_meta["anthropic/alwaysLoad"]`,
 * the tools a Claude session holds from its first message) is given with its whole description and input schema,
 * and every other tool by name, as a Claude session is given it, with where its whole definition is read. The model
 * ids Desktop accepts are listed, or the reason there are none is said. `acp-delivery.service.ts` decides how the
 * brief reaches the agent; nothing here knows.
 */

const ALWAYS_LOAD = "anthropic/alwaysLoad";

/** The model ids a session tool takes, or why there are none. */
type BriefModelIds =
  | { readonly kind: "desktop"; readonly ids: readonly string[] }
  | { readonly kind: "gateway"; readonly ids: readonly string[] }
  | { readonly kind: "none"; readonly reason: string };

interface BriefServer {
  /** The name the agent calls the server by. */
  readonly name: string;
  /** The agent's own config has a server of this name, and that one is the server its calls reach. */
  readonly isAgentsOwn?: boolean | undefined;
  /** The server's own `instructions`, as its `initialize` result gave them. */
  readonly instructions: string | undefined;
  /** The server's tools as its `tools/list` gave them; none when the session never saw its list. */
  readonly tools: readonly JsonRecord[] | undefined;
}

interface BriefInput {
  /** Desktop's `systemPrompt` and `appendSystemPrompt`, whole. */
  readonly desktopPrompt: string | undefined;
  readonly servers: readonly BriefServer[];
  /** Servers Desktop configured that the person's share keeps from the agent. */
  readonly offServerNames: readonly string[];
  readonly models: BriefModelIds;
  /** Claude's memory files, as `acp-memory.policy.ts` gives them. */
  readonly memory: string | undefined;
  /** The local skill index, as `acp-skill-index.policy.ts` gives it. */
  readonly skillIndex: string | undefined;
}

// Claude Code attributes a request with a volatile standalone header. Keep real instructions verbatim.
const ATTRIBUTION =
  /^x-anthropic-billing-header: cc_version=[^;\s]+; cc_entrypoint=[^;\s]+;(?: [a-z_]+=[^;\s]+;)*[ \t]*(?:\r?\n|$)/u;

function instructionOf(part: string): string {
  return part.replace(ATTRIBUTION, "");
}

/** The strings of a prompt field of Desktop's `initialize`, one or a list, that hold more than blanks, each as sent. */
function textPartsOf(value: unknown): readonly string[] {
  if (typeof value === "string") {
    if (value.trim().length > 0) {
      return [value];
    }
    return [];
  }
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0);
}

/** Desktop's `systemPrompt` then `appendSystemPrompt` from its `initialize`, each as sent; none when it sent neither. */
function desktopPromptOf(request: JsonRecord): string | undefined {
  const parts = [...textPartsOf(request.systemPrompt), ...textPartsOf(request.appendSystemPrompt)]
    .map(instructionOf)
    .filter((part) => part.trim().length > 0);
  if (parts.length === 0) {
    return undefined;
  }
  return parts.join("\n\n");
}

/** Whether Desktop marks `tool` as one a Claude session holds from its first message. */
function isAlwaysLoaded(tool: JsonRecord): boolean {
  return recordField(tool, "_meta")?.[ALWAYS_LOAD] === true;
}

/** The tool records of a `tools/list` result, as given; none when there is no list. */
function toolRecordsOf(toolsListResult: JsonRecord | undefined): readonly JsonRecord[] | undefined {
  let records: readonly JsonRecord[] | undefined;
  const tools = toolsListResult?.tools;
  if (Array.isArray(tools)) {
    records = tools.filter(isJsonRecord);
  }
  return records;
}

function namedToolsOf(tools: readonly JsonRecord[]): readonly { name: string; tool: JsonRecord }[] {
  const named: { name: string; tool: JsonRecord }[] = [];
  for (const tool of tools) {
    const name = stringField(tool, "name");
    if (name !== undefined && name.length > 0) {
      named.push({ name, tool });
    }
  }
  return named.sort(byName);
}

/** `agy` declares no tool of a server from its MCP config: each is called through `call_mcp_tool`. */
const CALLING_SECTION = [
  "## How Claude Desktop's tools are called here",
  'Claude Desktop names its tools `mcp__<server>__<tool>`. Here each one is the tool `<tool>` of the MCP server `<server>`, called with `call_mcp_tool` (`ServerName: "<server>"`, `ToolName: "<tool>"`, `Arguments: { ... }`). No tool of these servers is declared to you under a name of its own, and none goes through a `call_tool` tool.',
  "A tool whose description and input schema are written below is called from what is written. Any other tool's whole description and input schema are in its schema file, `<appDataDir>/mcp/<server>/<tool>.json`, the folder your MCP server list describes: read that file before your first call to the tool.",
];

function modelSectionOf(models: BriefModelIds): readonly string[] {
  const heading = "## Model ids";
  if (models.kind === "none") {
    return [
      heading,
      `No list of model ids reached this session: ${models.reason} Where a tool takes \`model\`, pass an id only when the person or a tool result gave it to you exactly; otherwise leave \`model\` out so the session inherits, and say that you did.`,
    ];
  }
  const listed = models.ids.map((id) => `\`${id}\``).join(", ");
  if (models.kind === "gateway") {
    return [
      heading,
      `Claude Desktop gave this session no list of model ids, so these are the ids its gateway serves, exactly as written. Pass one whole wherever a tool takes \`model\`: ${listed}.`,
    ];
  }
  return [
    heading,
    `These are the model ids Claude Desktop accepts, exactly as written. Pass one whole wherever a tool takes \`model\`: ${listed}.`,
  ];
}

function toolSectionOf(serverName: string, name: string, tool: JsonRecord): string {
  const desktopName = `mcp__${agyCatalogNameOf(serverName)}__${name}`;
  const lines = [`#### \`${serverName}\` tool \`${name}\` (Claude Desktop's \`${desktopName}\`)`];
  const description = stringField(tool, "description");
  if (description !== undefined && description.length > 0) {
    lines.push(description);
  }
  const schema = recordField(tool, "inputSchema");
  if (schema !== undefined) {
    lines.push(`Input schema:\n\`\`\`json\n${canonicalJsonOf(schema)}\n\`\`\``);
  }
  return lines.join("\n");
}

/** What is said of a server the session was never shown the instructions and tools of: where the agent reads them. */
function unseenServerLineOf(server: BriefServer): string {
  return `Claude Desktop did not say what this server's instructions and tools are. They are in its folder, \`<appDataDir>/mcp/${server.name}/\` (\`instructions.md\` when it gives any, and one schema file per tool): read them before your first call to it.`;
}

function serverSectionOf(server: BriefServer): readonly string[] {
  const sections = [`### Server \`${server.name}\``];
  if (server.isAgentsOwn === true) {
    sections.push(
      "Your own configuration has an MCP server of this name, and that one is the server your calls reach, not a second one from Claude Desktop.",
    );
  }
  if (server.instructions !== undefined && server.instructions.trim().length > 0) {
    sections.push(server.instructions);
  }
  if (server.tools === undefined) {
    sections.push(unseenServerLineOf(server));
    return sections;
  }
  const named = namedToolsOf(server.tools);
  const others: string[] = [];
  for (const { name, tool } of named) {
    if (isAlwaysLoaded(tool)) {
      sections.push(toolSectionOf(server.name, name, tool));
    } else {
      others.push(`\`${name}\``);
    }
  }
  if (others.length > 0) {
    sections.push(`Tools of \`${server.name}\` to read before the first call: ${others.join(", ")}.`);
  }
  return sections;
}

/** The whole brief; none when there is nothing of Desktop's or the person's to give. */
function sessionBriefOf(input: BriefInput): string | undefined {
  const hasContent =
    input.desktopPrompt !== undefined ||
    input.servers.length > 0 ||
    input.offServerNames.length > 0 ||
    input.memory !== undefined ||
    input.skillIndex !== undefined;
  if (!hasContent) {
    return undefined;
  }
  const sections: string[] = [
    "# Claude Desktop session",
    "This part of your instructions comes from Claude Desktop, through Seatd, for the session you are running in. It is rebuilt as the session's servers and tools change and stands in place of any earlier `Claude Desktop MCP Tools` section in your instructions.",
  ];
  if (input.servers.length > 0) {
    sections.push(...CALLING_SECTION);
  }
  sections.push(...modelSectionOf(input.models));
  if (input.desktopPrompt !== undefined) {
    sections.push("## Claude Desktop's instructions", input.desktopPrompt);
  }
  if (input.servers.length > 0) {
    sections.push("## Claude Desktop's MCP servers");
    for (const server of input.servers.toSorted(byName)) {
      sections.push(...serverSectionOf(server));
    }
  }
  if (input.offServerNames.length > 0) {
    const off = input.offServerNames
      .toSorted(compareText)
      .map((name) => `\`${name}\``)
      .join(", ");
    sections.push(
      `## MCP servers kept from this session\nThe person's MCP share keeps these servers of Claude Desktop out of this session, so their tools cannot be called here: ${off}.`,
    );
  }
  if (input.memory !== undefined) {
    sections.push(input.memory);
  }
  if (input.skillIndex !== undefined) {
    sections.push(input.skillIndex);
  }
  return sections.join("\n\n");
}

export type { BriefInput, BriefModelIds, BriefServer };
export { desktopPromptOf, isAlwaysLoaded, sessionBriefOf, textPartsOf, toolRecordsOf };
