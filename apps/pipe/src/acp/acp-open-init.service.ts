import type { AcpSessionDeps, AgyConnection, JsonRecord, TranscriptStore } from "./acp.types.ts";
import { systemInitFrame } from "./acp-frames.policy.ts";
import type { TurnOutput } from "./acp-interaction-work.types.ts";
import { readMcpStatus } from "./acp-mcp-readback.service.ts";
import type { McpWatch } from "./acp-mcp-status.types.ts";
import type { OpenSessionOptions } from "./acp-open.types.ts";
import { DECLARED_FEATURE_NAMES } from "./acp-request-decisions.policy.ts";
import type { CarriedRow, CommandStopTarget } from "./acp-session-deps.types.ts";
import { createTurnDrawer, type TurnDrawer } from "./acp-turn.service.ts";

/*
 * What `acp-open.service.ts` makes for Desktop once `agy` has opened: Claude's initial `system init` frame, with the
 * session's MCP servers as Connectors read them back, and the drawer that turns `agy`'s updates into Claude's frames.
 */

/** Writes the session's `system init` frame, unless an `agy` it opened before had it written. */
async function emitSystemInit(
  deps: AcpSessionDeps,
  options: {
    readonly sessionId: string;
    readonly model: string;
    readonly sessionOptions: OpenSessionOptions;
    readonly mcpWatches: ReadonlyMap<string, McpWatch>;
    readonly ownMcpWatch: McpWatch;
  },
): Promise<void> {
  const { sessionOptions } = options;
  if (sessionOptions.shouldSkipSystemInit === true) {
    return;
  }
  const mcp = await readMcpStatus(deps, {
    ...sessionOptions.mcp,
    watches: options.mcpWatches,
    ownWatch: options.ownMcpWatch,
    manifests: new Map(),
    isDescribed: false,
  });
  deps.writeLine(
    systemInitFrame(
      { sessionId: options.sessionId, uuid: () => deps.uuid() },
      {
        cwd: sessionOptions.cwd(),
        capabilities: DECLARED_FEATURE_NAMES,
        model: options.model,
        permissionMode: sessionOptions.permissionMode,
        commands: sessionOptions.commands(),
        version: deps.launch.version,
        mcpServers: mcp.rows,
        skills: sessionOptions.skills?.() ?? [],
      },
    ),
  );
}

/** Every id Desktop holds one of the rows under: the row's own tool use, and the call a task's row was left of. */
function carriedCallsOf(rows: readonly CarriedRow[]): readonly string[] {
  return rows.flatMap(({ toolUseId, ofCall }) => {
    if (ofCall === undefined) {
      return [toolUseId];
    }
    return [toolUseId, ofCall];
  });
}

function drawerOf(
  deps: AcpSessionDeps,
  options: {
    readonly sessionId: string;
    readonly transcript: TranscriptStore;
    readonly parentSessionId: string;
    readonly isResumedConversation: boolean;
    /** The model the connection's `agy` was started with. */
    readonly model: string;
    /**
     * The connection the drawer draws: its number names it in the log, its launch witness's bindings tie a task to
     * its call, and its launches are watched, never signalled, for a command whose turn was interrupted.
     */
    readonly connection: Pick<AgyConnection, "generation" | "bindings" | "launches">;
    /** The folder the session works in as a line is written. */
    cwd(): string;
    readonly witnessMcp?: ((server: string) => (() => void) | undefined) | undefined;
    /** What a drawn turn drew, for the session's interaction trace. */
    onTurnOutput?(output: TurnOutput): void;
  },
): TurnDrawer {
  const { connection } = options;
  return createTurnDrawer({
    owner: {
      sessionId: options.sessionId,
      get cwd(): string {
        return options.cwd();
      },
      version: deps.launch.version,
      entrypoint: "claude-desktop",
    },
    transcript: options.transcript,
    newTaskRowId: () => `acp-task-${deps.uuid()}`,
    model: options.model,
    generation: connection.generation,
    carriedRows: () => deps.carriedLaunches?.listed() ?? [],
    carriedCalls: () => carriedCallsOf(deps.carriedLaunches?.rows() ?? []),
    launchBindings: connection.bindings,
    watchLaunch: (target: CommandStopTarget): Promise<boolean> | undefined =>
      connection.launches?.watchCommand?.(target),
    stopSettleMs: deps.stopSettleMs,
    turnTimer: deps.turnTimer,
    parentSessionId: options.parentSessionId,
    subagentWatch: deps.subagentWatch,
    isResumedConversation: options.isResumedConversation,
    now: () => deps.now(),
    uuid: () => deps.uuid(),
    writeLine: (line: JsonRecord): void => deps.writeLine(line),
    log: (line: string): void => deps.log(line),
    witnessMcp: options.witnessMcp,
    onTurnOutput: options.onTurnOutput,
  });
}

export { drawerOf, emitSystemInit };
