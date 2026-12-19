import type { AcpAnswer, AcpConnection, AcpMcpServer, AcpSessionDeps } from "./acp.types.ts";
import { type McpEvidence, readMcpStatus } from "./acp-mcp-readback.service.ts";
import type { AppliedMcpServer, McpWatch } from "./acp-mcp-status.types.ts";
import { resumeWithBrief } from "./acp-open-handshake.service.ts";
import { sleepOnTimer, timerOf } from "./acp-timer.service.ts";

/*
 * Has `agy` connect the MCP servers of its MCP folder before the session is handed to Desktop. `agy` connects
 * servers it reads from a config file only when the first prompt of its process starts, and without holding that
 * prompt for them: the turn that triggers the connecting does not have their tools, and with no other lazy server
 * known it has no `call_mcp_tool` either (measured with agy 1.5.22, December 2026; no ACP request starts the
 * connecting and an empty prompt is refused before it). So opening sends one short notice as that first prompt and
 * cancels it as soon as every server the session registered has connected, by the same evidence Desktop's Connectors
 * are drawn from: its tool list asked of this session's loopback, or its folder written in `agy`'s catalog. A server
 * neither shows (one `agy` connects itself, with its catalog not read here) is given until `agy` ends the notice's
 * turn itself. Cancelled
 * the moment the last server listed, the next prompt was measured to hold every server's tools, 6 times in 6. The
 * notice stays in `agy`'s conversation as one line, and `agy` may have begun a model call for it. Nothing of the
 * turn is drawn in Desktop: the session is not live yet, so its updates are dropped and a permission it asks for is
 * refused (`acp-session-incoming.service.ts`).
 */

const NOTICE =
  "(Session setup notice from Seatd, which runs this Claude Desktop session: your MCP servers are connecting. Call no tool. Reply with only the word OK.)";
const DEFAULT_GATE_MS = 15_000;
const POLL_MS = 25;

interface McpGateOptions {
  readonly connection: AcpConnection;
  readonly acpSessionId: string;
  /** The servers the session registered in the MCP folder. */
  readonly serverNames: readonly string[];
  readonly mcp: McpEvidence;
  /** When this `agy` was handed the servers: a connection seen before it is another process's. */
  readonly since: number;
}

interface McpGate {
  /** `agy` ended while the servers were connecting. */
  readonly isEnded: boolean;
  /** Every registered server connected before the wait was over. */
  readonly isConnected: boolean;
  /** The notice's length, which opens the conversation of a new session. */
  readonly noticeChars: number;
}

/** What the session can tell of one registered server's connecting. */
type Sight =
  /** `agy` was seen connecting it, or it settled as failed. */
  | "settled"
  | "pending"
  /** `agy` connects it itself and nothing this session can read shows it: its catalog is not read here. */
  | "unseen";

function sightOf(
  name: string,
  row: AppliedMcpServer | undefined,
  options: McpGateOptions & { readonly hasCatalog: boolean },
): Sight {
  if (row === undefined) {
    // A server of the session's own, which Desktop does not list: only its tool list on the loopback shows it.
    const listedAt = options.mcp.toolsListedAt(name);
    if (listedAt !== undefined && listedAt >= options.since) {
      return "settled";
    }
    return "pending";
  }
  if (row.status === "pending") {
    return "pending";
  }
  const isRelayed = row.transport === "sdk" || options.mcp.externalHttpReadbackOf?.(name) !== undefined;
  if (!(isRelayed || options.hasCatalog)) {
    return "unseen";
  }
  return "settled";
}

async function sightsOf(deps: AcpSessionDeps, options: McpGateOptions): Promise<readonly Sight[]> {
  const waiting: McpWatch = { since: options.since, settledAt: Number.POSITIVE_INFINITY };
  const { rows } = await readMcpStatus(deps, {
    ...options.mcp,
    watches: new Map(options.serverNames.map((name) => [name, waiting])),
    ownWatch: undefined,
    manifests: new Map(),
    isDescribed: false,
  });
  const desktopRows = new Map(rows.filter((row) => row.scope !== "user").map((row) => [row.name, row]));
  const hasCatalog = deps.readAgyCatalog !== undefined;
  return options.serverNames.map((name) => sightOf(name, desktopRows.get(name), { ...options, hasCatalog }));
}

/**
 * What the session sees of the registered servers once none is still awaited, `agy` has ended, or the wait is over.
 * A server nothing shows is given until `agy` ends the notice's turn itself: by then its prompt has started, which is
 * when `agy` begins connecting, where a cancel sent at once was measured to connect nothing.
 */
async function settledSightsOf(
  deps: AcpSessionDeps,
  options: McpGateOptions,
  wait: { answered(): AcpAnswer | undefined; readonly until: number },
): Promise<readonly Sight[]> {
  const timer = timerOf(deps);
  const sights = await sightsOf(deps, options);
  const answer = wait.answered();
  const isAwaited = sights.includes("pending") || (sights.includes("unseen") && answer === undefined);
  if (!isAwaited || answer?.kind === "ended" || timer.monotonicNow() >= wait.until) {
    return sights;
  }
  await sleepOnTimer(timer, POLL_MS);
  return await settledSightsOf(deps, options, wait);
}

/** Sends the notice, waits for the registered servers to connect (or the wait to run out) and ends the notice's turn. */
async function connectMcpFolderServers(deps: AcpSessionDeps, options: McpGateOptions): Promise<McpGate> {
  const { connection, acpSessionId } = options;
  let answer: AcpAnswer | undefined;
  const prompted = connection
    .request("session/prompt", { sessionId: acpSessionId, prompt: [{ type: "text", text: NOTICE }] })
    .then((answered: AcpAnswer): AcpAnswer => {
      answer = answered;
      return answered;
    });
  const timer = timerOf(deps);
  const sights = await settledSightsOf(deps, options, {
    answered: () => answer,
    until: timer.monotonicNow() + (deps.mcpGateMs ?? DEFAULT_GATE_MS),
  });
  const isConnected = !sights.includes("pending");
  if (answer === undefined) {
    connection.notify("session/cancel", { sessionId: acpSessionId });
  }
  const settled = await prompted;
  if (!isConnected && settled.kind !== "ended") {
    deps.log(
      `seatd-pipe: agy had not connected every MCP server after ${deps.mcpGateMs ?? DEFAULT_GATE_MS}ms; the session opens without waiting`,
    );
  }
  return { isEnded: settled.kind === "ended", isConnected, noticeChars: NOTICE.length };
}

interface McpFolderSettling extends McpGateOptions {
  /** The servers that went over ACP, which every resume names again. */
  readonly acpServers: readonly AcpMcpServer[];
  /** The brief the session was opened with; none when the agent takes no appended system prompt. */
  readonly sentBrief: string | undefined;
  readonly hasNativeAppend: boolean;
  /** The session's brief as it is now. */
  brief(): string | undefined;
}

interface McpFolderSettled {
  readonly isEnded: boolean;
  /** The brief `agy` holds after settling. */
  readonly sentBrief: string | undefined;
  /** The notice's length when one was sent. */
  readonly noticeChars: number | undefined;
}

/**
 * Connects the MCP folder's servers, then gives `agy` the brief again when connecting them changed it: a server
 * Desktop sent no manifest for says what its instructions and tools are only as `agy` first asks it.
 */
async function settleMcpFolder(deps: AcpSessionDeps, options: McpFolderSettling): Promise<McpFolderSettled> {
  const { sentBrief } = options;
  if (options.serverNames.length === 0) {
    return { isEnded: false, sentBrief, noticeChars: undefined };
  }
  const gate = await connectMcpFolderServers(deps, options);
  if (gate.isEnded) {
    return { isEnded: true, sentBrief, noticeChars: gate.noticeChars };
  }
  const brief = options.brief();
  if (!options.hasNativeAppend || brief === sentBrief) {
    return { isEnded: false, sentBrief, noticeChars: gate.noticeChars };
  }
  const resumed = await resumeWithBrief(options.connection, {
    sessionId: options.acpSessionId,
    cwd: deps.cwd,
    mcpServers: options.acpServers,
    brief,
  });
  if (resumed.kind === "result") {
    return { isEnded: false, sentBrief: brief, noticeChars: gate.noticeChars };
  }
  return { isEnded: resumed.kind === "ended", sentBrief, noticeChars: gate.noticeChars };
}

export type { McpFolderSettled };
export { settleMcpFolder };
