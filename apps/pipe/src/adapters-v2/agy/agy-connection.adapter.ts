import type { JsonRecord, WakeupTranscriptStep } from "../../acp/acp.types.ts";
import type { AgyChildren } from "../../acp/acp-agy-children.adapter.ts";
import { witnessLaunchesOf } from "../../acp/acp-command-stop.adapter.ts";
import { stringField } from "../../acp/acp-json.policy.ts";
import { isToken } from "../../acp/acp-launch-identity.policy.ts";
import type { LaunchWitness } from "../../acp/acp-launch-witness.adapter.ts";
import type { LaunchBindings } from "../../acp/acp-task-lifecycle.types.ts";
import { createWakeupWatchPort } from "../../acp/acp-wakeup-watch.adapter.ts";
import type { AgyConnection } from "../../acp/agy-connection.types.ts";
import type { AgyState } from "../../adapters/agy-state/agy-state.adapter.ts";
import { listenForHooks } from "../../adapters/host-files/agy-hook-socket.adapter.ts";
import { writePrivateFileSync } from "../../adapters/host-files/replace-file.adapter.ts";
import { hostBootId, hostPidDomain, hostProcesses } from "../../composition/platform.ts";
import { type AgyLink, linkAgy } from "./agy-connection.service.ts";
import { killedReasonOf } from "./agy-ended-early.policy.ts";
import type { AgyPipeDeps } from "./agy-pipe.types.ts";
import { marksHeldIn } from "./agy-pipe-context.policy.ts";
import { hookRunOf } from "./agy-pipe-lines.policy.ts";
import { type AgyProcess, startAgyProcess } from "./agy-process.adapter.ts";
import { type AgyWord, wordOf } from "./agy-words.policy.ts";

/*
 * The connection of one session to `agy`: its process, the hooks it runs from the session's private folder, and the
 * transcript it writes. That folder also witnesses the commands `agy` runs (`acp-launch-witness.adapter.ts`).
 */

const WORDS_LIMIT = 4096;
/** How often the conversation's folder is looked in for the word of a parked process. */
const LOOK_MS = 500;
const PATH_VARIABLE = "PATH";
const IMAGE_TYPE = "image/";

interface AgyConnectionOptions {
  readonly binary: string;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The folders the session gives `agy`, its MCP servers' among them. */
  readonly folders: readonly string[];
  /** The connection's own from here: closed with it. */
  readonly witness: LaunchWitness;
  readonly bindings: LaunchBindings;
  readonly children: AgyChildren;
  readonly agy: AgyState;
  log(line: string): void;
}

function saveImage(dir: string, image: JsonRecord): string {
  const kind = (stringField(image, "mimeType") ?? "").slice(IMAGE_TYPE.length);
  const path = `${dir}/${crypto.randomUUID()}.${kind}`;
  writePrivateFileSync(path, Uint8Array.fromBase64(stringField(image, "data") ?? ""));
  return path;
}

async function marksHeldOf(agy: AgyState, conversation: string): Promise<readonly string[]> {
  const whole = await agy.readFullTranscriptTail(conversation, Number.MAX_SAFE_INTEGER);
  return marksHeldIn(new TextDecoder().decode(whole?.bytes));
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
  const images = `${witness.dir}/images`;
  const { start, lastWords, kill } = agyProcessesOf(options);
  const link = linkAgy({
    log,
    start,
    retryPasswordStore: agy.retryPasswordStore,
    stopCommands: (calls: readonly string[]): void => {
      for (const call of calls) {
        // A call that ran no command has no launch, and nothing is signalled for it.
        launches.stopCommand({ taskId: call, token: bindings.tokenOf?.(call) }).catch(log);
      }
    },
    commandEnds: async (call: string): Promise<boolean> => {
      const token = bindings.tokenOf?.(call);
      return isToken(token) && (await launches.commandEnds({ taskId: call, token }));
    },
    unreadWords: async (conversation: string): Promise<readonly AgyWord[]> =>
      (await agy.readUnreadMessages(conversation)).flatMap((text) => wordOf(text) ?? []),
    nextLook: (): Promise<void> => Bun.sleep(LOOK_MS),
    watch: (agySessionId: string, onStep: (step: WakeupTranscriptStep) => void) =>
      transcripts.watch({ agySessionId, onStep }),
    marksHeld: (conversation: string) => marksHeldOf(agy, conversation),
    saveImage: (image: JsonRecord): string => saveImage(images, image),
  });
  const hooks = hearHooks(witness.dir, link);
  return {
    ...link,
    images,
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

export { createAgyConnection };
