import type { AcpConnection, AcpSessionDeps, JsonRecord, TranscriptStore } from "./acp.types.ts";
import { systemInitFrame } from "./acp-frames.policy.ts";
import type { TurnOutput } from "./acp-interaction-work.types.ts";
import { readMcpStatus } from "./acp-mcp-readback.service.ts";
import type { McpWatch } from "./acp-mcp-status.types.ts";
import type { OpenSessionOptions } from "./acp-open.types.ts";
import type { CommandStopTarget } from "./acp-session-deps.types.ts";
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
    readonly acpSessionId: string;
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
  // An `available_commands_update` read in the same chunk as the session/new answer is drained first.
  await Promise.resolve();
  deps.writeLine(
    systemInitFrame(
      { sessionId: options.sessionId, uuid: () => deps.uuid() },
      {
        cwd: deps.cwd,
        model: options.model,
        permissionMode: sessionOptions.permissionMode,
        commands: sessionOptions.commands(options.acpSessionId),
        version: deps.launch.version,
        mcpServers: mcp.rows,
        skills: sessionOptions.skills?.() ?? [],
      },
    ),
  );
}

function drawerOf(
  deps: AcpSessionDeps,
  options: {
    readonly sessionId: string;
    readonly transcript: TranscriptStore;
    readonly parentSessionId: string;
    readonly isResumedConversation: boolean;
    /**
     * The connection the drawer draws: its number names it in the log, its launch witness's bindings tie a task to
     * its call, and its launches are watched, never signalled, for a command whose turn was interrupted.
     */
    readonly connection: Pick<AcpConnection, "generation" | "bindings" | "launches">;
    /** What a drawn turn drew, for the session's interaction trace. */
    onTurnOutput?(output: TurnOutput): void;
  },
): TurnDrawer {
  const { connection } = options;
  return createTurnDrawer({
    owner: {
      sessionId: options.sessionId,
      cwd: deps.cwd,
      version: deps.launch.version,
      entrypoint: "claude-desktop",
    },
    transcript: options.transcript,
    newTaskRowId: () => `acp-task-${deps.uuid()}`,
    generation: connection.generation,
    carriedRows: () => deps.carriedLaunches?.listed() ?? [],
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
    onTurnOutput: options.onTurnOutput,
  });
}

export { drawerOf, emitSystemInit };
