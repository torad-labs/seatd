import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { messageOf } from "@seatd/protocol/thrown-error";
import type { AgyChildren } from "../../acp/acp-agy-children.adapter.ts";
import { linesOfBytes } from "../../acp/acp-files.adapter.ts";
import { stripChildCredentials } from "../../child-credentials.policy.ts";
import type { AgyPipeDeps, AgyProgram } from "./agy-pipe.types.ts";
import { isGiveUpLine, isPipeLine, pipeArgsOf } from "./agy-pipe-lines.policy.ts";

/* Starts `agy` on its own pipe, reads what it writes, and ends it. */

/** How long `agy` has to end once it is asked to, before it is killed. */
const END_GRACE_MS = 3000;
/** How long its output is read on after it ended: a command it left running may hold the pipe open for good. */
const EXIT_DRAIN_GRACE_MS = 250;
/** The session's hook decides every call, and `agy`'s own deny rules still hold (agy 1.6.2). */
const ASKS_ONLY_THE_HOOK = "--dangerously-skip-permissions";
const ADD_DIR = "--add-dir";

interface AgyProcessOptions {
  readonly binary: string;
  /** Keep native approval checks in addition to the hook on a direct binding. */
  readonly hasNativeApproval?: boolean;
  /** Where it starts when the conversation names no folder; where this process is when neither does. */
  readonly cwd?: string | undefined;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The folders it is given beside the session's own. */
  readonly folders: readonly string[];
  /** Where the process is held until its exit is seen. */
  readonly children: AgyChildren;
  /** What `agy` writes that is none of its pipe's lines. */
  onWords(line: string): void;
}

interface AgyProcess extends AgyProgram {
  finishInput(): void;
  /** The signal that ended it; none while it runs, or when it ended by itself. */
  endSignal(): NodeJS.Signals | number | null;
}

function hasEnded(proc: Pick<Bun.Subprocess, "exitCode" | "signalCode">): boolean {
  return proc.exitCode !== null || proc.signalCode !== null;
}

/** The end of the process, once what it wrote is read or has had its time. */
async function endOf(proc: Pick<Bun.Subprocess, "exited">, read: Promise<unknown>): Promise<void> {
  await proc.exited;
  await Promise.race([read, Bun.sleep(EXIT_DRAIN_GRACE_MS)]);
}

/** Asks the process to end with `signal`, and kills it when it outstays its grace. */
function endProcess(proc: Pick<Bun.Subprocess, "kill" | "exited">, signal: "SIGINT" | "SIGTERM"): void {
  proc.kill(signal);
  const outstayed = setTimeout(() => proc.kill("SIGKILL"), END_GRACE_MS);
  const gone = (): void => clearTimeout(outstayed);
  proc.exited.then(gone, gone);
}

function approvalFlags(options: Pick<AgyProcessOptions, "hasNativeApproval">): readonly string[] {
  if (options.hasNativeApproval === true) {
    return [];
  }
  return [ASKS_ONLY_THE_HOOK];
}
function agyCommand(
  options: Pick<AgyProcessOptions, "binary" | "folders" | "hasNativeApproval">,
  started: Pick<Parameters<AgyPipeDeps["start"]>[0], "settings" | "conversation">,
): string[] {
  return [
    options.binary,
    ...pipeArgsOf(started.settings, started.conversation),
    ...approvalFlags(options),
    ...[...(started.settings.folders ?? []), ...options.folders].flatMap((folder) => [ADD_DIR, folder]),
  ];
}
function startAgyProcess(
  options: AgyProcessOptions,
  started: Parameters<AgyPipeDeps["start"]>[0],
): AgyProcess {
  if (!options.children.mayStart()) {
    throw new Error("agy was not started: the launcher is gone");
  }
  const id = crypto.randomUUID();
  const { settings } = started;
  const cwd = settings.cwd ?? options.cwd;
  const proc = Bun.spawn({
    cmd: agyCommand({ ...options, binary: Bun.which(options.binary) ?? options.binary }, started),
    ...(cwd !== undefined && { cwd }),
    env: { ...stripChildCredentials(options.env), [SEATD_VARIABLE.agyProcess.current]: id },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  options.children.own(proc);
  const readLines = async (
    output: typeof proc.stdout,
    isForDriver: (line: string) => boolean,
  ): Promise<void> => {
    for await (const line of linesOfBytes(output)) {
      if (isForDriver(line)) {
        started.onLine(line);
      } else {
        options.onWords(line);
      }
    }
  };
  const read = Promise.all([readLines(proc.stdout, isPipeLine), readLines(proc.stderr, isGiveUpLine)]);
  // `agy` takes no more messages then, and its end is on its way.
  const inputClosed = (error: unknown): void => options.onWords(`agy closed its input: ${messageOf(error)}`);
  return {
    id,
    isOver: (): boolean => hasEnded(proc),
    say: (text: string): boolean => {
      if (hasEnded(proc)) {
        return false;
      }
      try {
        proc.stdin.write(text);
        // What the pipe has no room for yet goes later, and fails later.
        Promise.resolve(proc.stdin.flush()).catch(inputClosed);
      } catch (error: unknown) {
        inputClosed(error);
        return false;
      }
      return true;
    },
    finishInput: (): void => {
      Promise.resolve(proc.stdin.end()).catch(inputClosed);
    },
    interrupt: (): void => endProcess(proc, "SIGINT"),
    close: (): void => {
      proc.stdin.end();
      endProcess(proc, "SIGTERM");
    },
    kill: (): void => proc.kill("SIGKILL"),
    endSignal: (): NodeJS.Signals | number | null => proc.signalCode,
    exited: endOf(proc, read),
  };
}

export type { AgyProcess };
export { agyCommand, startAgyProcess };
