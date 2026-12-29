import { messageOf } from "@seatd/protocol/thrown-error";
import type { WakeupTranscriptStep } from "../../acp/acp.types.ts";
import type { AgyChildren } from "../../acp/acp-agy-children.adapter.ts";
import { witnessLaunchesOf } from "../../acp/acp-command-stop.adapter.ts";
import { isToken } from "../../acp/acp-launch-identity.policy.ts";
import type { LaunchWitness } from "../../acp/acp-launch-witness.adapter.ts";
import type { CommandStopResult } from "../../acp/acp-session-deps.types.ts";
import type { LaunchBindings } from "../../acp/acp-task-lifecycle.types.ts";
import { createWakeupWatchPort } from "../../acp/acp-wakeup-watch.adapter.ts";
import type { AgyConnection, AttachedFile } from "../../acp/agy-connection.types.ts";
import type { AgyState } from "../../adapters/agy-state/agy-state.adapter.ts";
import { listenForHooks } from "../../adapters/host-files/agy-hook-socket.adapter.ts";
import { saveAttachedSync } from "../../adapters/host-files/attached-files.adapter.ts";
import { hostBootId, hostPidDomain, hostProcesses } from "../../composition/platform.ts";
import { type AgyLink, linkAgy } from "./agy-connection.service.ts";
import { killedReasonOf } from "./agy-ended-early.policy.ts";
import type { AgyPipeDeps } from "./agy-pipe.types.ts";
import { marksHeldIn } from "./agy-pipe-context.policy.ts";
import { hookRunOf } from "./agy-pipe-lines.policy.ts";
import { type AgyProcess, startAgyProcess } from "./agy-process.adapter.ts";

/*
 * The connection of one session to `agy`: its process, the hooks it runs from the session's private folder, and the
 * transcript it writes. That folder also witnesses the commands `agy` runs (`acp-launch-witness.adapter.ts`).
 */

const WORDS_LIMIT = 4096;
const PATH_VARIABLE = "PATH";

interface AgyConnectionOptions {
  readonly binary: string;
  /** Where its processes start when the conversation is opened in no folder. */
  readonly cwd?: string | undefined;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The folders every process of it is given: that of the session's MCP servers. */
  readonly folders: readonly string[];
  /** The connection's own from here: closed with it. */
  readonly witness: LaunchWitness;
  readonly bindings: LaunchBindings;
  readonly children: AgyChildren;
  readonly agy: AgyState;
  log(line: string): void;
}

async function marksHeldOf(agy: AgyState, conversation: string): Promise<readonly string[]> {
  const whole = await agy.whole.readTranscript(conversation, { from: 0 });
  return marksHeldIn(new TextDecoder().decode(whole?.bytes));
}

/** Whether a stop saw its command's whole group gone: at once, or by the end of what it watches after its wait. */
async function endSeenBy(stop: CommandStopResult): Promise<boolean> {
  if (stop.outcome === "stopped") {
    return true;
  }
  if (stop.outcome === "pending" || stop.outcome === "uncertain") {
    return await stop.ended;
  }
  return false;
}

/**
 * The stops of the connection's commands, and when each command is seen to have ended. A stop looks for the end often
 * while it waits; the watch begun with the command's row, by then, only now and again. So a command that was stopped
 * is known to have ended by its stop where that saw it, and by the watch otherwise.
 */
function commandStopsOf(
  launches: ReturnType<typeof witnessLaunchesOf>,
  { bindings, log }: Pick<AgyConnectionOptions, "bindings" | "log">,
): Pick<AgyPipeDeps, "stopCommands" | "commandEnds"> {
  const stopped = new Map<string, Promise<boolean>>();
  const unseen = (error: unknown): boolean => {
    log(messageOf(error));
    return false;
  };
  return {
    stopCommands: (calls: readonly string[]): void => {
      for (const call of calls) {
        // A call that ran no command has no launch, and nothing is signalled for it.
        const stop = launches.stopCommand({ taskId: call, token: bindings.tokenOf?.(call) });
        stopped.set(call, stop.then(endSeenBy).catch(unseen));
      }
    },
    commandEnds: async (call: string): Promise<boolean> => {
      const token = bindings.tokenOf?.(call);
      if (!isToken(token)) {
        return false;
      }
      const watched = launches.commandEnds({ taskId: call, token });
      return ((await stopped.get(call)) ?? false) || (await watched);
    },
  };
}

/** Hands each hook `agy` runs to its connection; one of an event the session has no part in is let go. */
function hearHooks(dir: string, link: Pick<AgyLink, "hook">): { close(): void } {
  return listenForHooks(dir, (hook): void => {
    const run = hookRunOf(hook);
    if (run === undefined) {
      hook.answer({});
    } else {
      link.hook(run);
    }
  });
}

/** Starts the conversation's processes, one after another, and answers for the newest. */
function agyProcessesOf(
  options: AgyConnectionOptions,
): Pick<AgyPipeDeps, "start"> & Required<Pick<AgyConnection, "lastWords" | "kill">> {
  const { witness } = options;
  let running: AgyProcess | undefined;
  /** What the newest process wrote. */
  let words = "";
  const processOptions = {
    ...options,
    env: { ...options.env, [PATH_VARIABLE]: `${witness.binDir}:${options.env.PATH ?? ""}` },
    folders: [...options.folders, witness.dir],
    onWords: (line: string): void => {
      words = `${words}${line}\n`.slice(-WORDS_LIMIT);
    },
  };
  return {
    start: (started: Parameters<AgyPipeDeps["start"]>[0]): AgyProcess => {
      words = "";
      running = startAgyProcess(processOptions, started);
      return running;
    },
    lastWords: (): string => killedReasonOf(running?.endSignal()) ?? words,
    kill: (): void => running?.kill(),
  };
}

function createAgyConnection(options: AgyConnectionOptions): AgyConnection {
  const { witness, bindings, agy, log } = options;
  const launches = witnessLaunchesOf({
    witnessDir: witness.dir,
    facts: hostProcesses,
    origin: witness.origin,
    host: { pidDomain: hostPidDomain(), bootId: hostBootId() },
    log,
  });
  const transcripts = createWakeupWatchPort(agy, { isWhole: true });
  const attached = `${witness.dir}/attached`;
  const { start, lastWords, kill } = agyProcessesOf(options);
  const link = linkAgy({
    log,
    start,
    retryPasswordStore: agy.retryPasswordStore,
    ...commandStopsOf(launches, options),
    watch: (agySessionId: string, onStep: (step: WakeupTranscriptStep) => void) =>
      transcripts.watch({ agySessionId, onStep }),
    marksHeld: (conversation: string) => marksHeldOf(agy, conversation),
    saveAttached: (file: AttachedFile): string => saveAttachedSync(attached, file),
  });
  const hooks = hearHooks(witness.dir, link);
  return {
    ...link,
    attached,
    generation: witness.generation,
    launches,
    bindings,
    lastWords,
    kill,
    close: (): void => {
      link.close();
      hooks.close();
      // A stop still watching a command it signalled watches no longer through this connection.
      launches.close();
      // A command that outlives `agy` finds no shim then, and runs its shell as it is. The records of a command
      // Desktop is still shown a row for are kept by the process's witnesses.
      witness.close();
    },
  };
}

/** A supervised raw process for a direct binding. No bridge turns, reconnect, intake or handover. */
function startNativeAgy(options: {
  readonly binary: string;
  readonly witness: LaunchWitness;
  readonly children: AgyChildren;
  readonly started: Parameters<AgyPipeDeps["start"]>[0];
  readonly hook: AgyLink["hook"];
  onWords(line: string): void;
}): { readonly program: AgyProcess; readonly hooks: ReturnType<typeof hearHooks> } {
  const { witness, binary, children, started, onWords } = options;
  const hooks = hearHooks(witness.dir, { hook: options.hook });
  try {
    const program = startAgyProcess(
      {
        binary,
        children,
        onWords,
        hasNativeApproval: true,
        folders: [witness.dir],
        env: { ...Bun.env, [PATH_VARIABLE]: `${witness.binDir}:${Bun.env.PATH ?? ""}` },
      },
      started,
    );
    return { program, hooks };
  } catch (error: unknown) {
    hooks.close();
    throw error;
  }
}

export { createAgyConnection, startNativeAgy };
