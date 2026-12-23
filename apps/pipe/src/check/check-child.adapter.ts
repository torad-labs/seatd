import { hostSignals } from "../composition/platform.ts";
import type { ByteReader } from "../pipe/pipe-stream.types.ts";
import { type CheckEnv, variablesOf } from "./check-env.policy.ts";

/*
 * Runs one short command the check asks of the agent (its version, its own delete) with an end the check controls. The command
 * runs in a process group of its own; when its time runs out, or the run is stopped, the group is killed and the
 * answer is decided at once. Once the command exited, what it wrote is read for only a moment more: a process it
 * left behind that holds its output never holds the run. It starts from the run's environment, never the person's
 * whole one, so it is handed no more than the translator.
 */

/** Once the command exited, how long a pipe a process it left still holds may take to hand over what it wrote. */
const DRAIN_MS = 100;
/** Most characters kept of what the command wrote; the rest is read and dropped. */
const KEPT_OUTPUT = 65_536;

/** How a command ended: its exit code, or that it ran out of time or was stopped, and the end of what it wrote. */
interface ChildEnd {
  readonly how: "exited" | "timedOut" | "stopped" | "notStarted";
  readonly code: number | undefined;
  readonly said: string;
}

/** One output pipe read as it comes, so what arrived is kept when the run stops waiting on it. */
interface Capture {
  readonly ended: Promise<void>;
  text(): string;
  stop(): void;
}

function codeOf(error: unknown): unknown {
  if (error instanceof Error && "code" in error) {
    return error.code;
  }
  return undefined;
}

async function readAll(reader: ByteReader, add: (bytes: Uint8Array) => void): Promise<void> {
  const read = await reader.read();
  if (read.done) {
    return;
  }
  add(read.value);
  await readAll(reader, add);
}

function captureOf(stream: ReadableStream<Uint8Array>): Capture {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const ended = readAll(reader, (bytes: Uint8Array): void => {
    text = `${text}${decoder.decode(bytes, { stream: true })}`.slice(-KEPT_OUTPUT);
  }).then(
    () => undefined,
    (error: unknown) => {
      text = `${text}\n(reading its output failed: ${String(error)})`;
    },
  );
  return {
    ended,
    text: (): string => text,
    stop: (): void => {
      reader.cancel().then(
        () => undefined,
        (error: unknown) => {
          if (codeOf(error) !== "ERR_INVALID_STATE") {
            process.stderr.write(
              `seatd-pipe --check: could not stop reading a command's output: ${String(error)}\n`,
            );
          }
        },
      );
    },
  };
}

/**
 * Kills the command's process group, led by the check's own child: reached through any process of it still running,
 * and never once the child is reaped and its number may be another's. A group already gone is fine.
 */
function killGroup(child: Bun.Subprocess<"ignore", "pipe", "pipe">): void {
  const isReaped = child.exitCode !== null || child.signalCode !== null;
  const group = { pgid: child.pid, leader: { kind: "child", isReaped } } as const;
  const delivery = hostSignals().signalGroup(group, "SIGKILL");
  if (delivery === "refused" || delivery === "unknown") {
    process.stderr.write(
      `seatd-pipe --check: could not end process group ${String(child.pid)}: the signal was ${delivery}\n`,
    );
  }
}

/** Waits for the command's exit, its time, or the run's stop, whichever comes first. */
async function firstEnd(
  child: Bun.Subprocess<"ignore", "pipe", "pipe">,
  input: { readonly limitMs: number; readonly stop: AbortSignal },
): Promise<ChildEnd["how"]> {
  const cut = Promise.withResolvers<ChildEnd["how"]>();
  const timer = setTimeout(() => cut.resolve("timedOut"), input.limitMs);
  const onStop = (): void => {
    killGroup(child);
    cut.resolve("stopped");
  };
  input.stop.addEventListener("abort", onStop, { once: true });
  if (input.stop.aborted) {
    onStop();
  }
  try {
    return await Promise.race([child.exited.then((): ChildEnd["how"] => "exited"), cut.promise]);
  } finally {
    clearTimeout(timer);
    input.stop.removeEventListener("abort", onStop);
  }
}

/** Runs `command` within `limitMs`, or until `stop` aborts; its pipes never decide when it ends. */
async function runChild(
  command: readonly string[],
  input: {
    readonly env: CheckEnv;
    readonly limitMs: number;
    readonly stop: AbortSignal;
  },
): Promise<ChildEnd> {
  // A run already stopped starts nothing: a command started now could only be killed before it did its work.
  if (input.stop.aborted) {
    return { how: "stopped", code: undefined, said: "" };
  }
  let child: Bun.Subprocess<"ignore", "pipe", "pipe">;
  try {
    child = Bun.spawn([...command], {
      env: { ...variablesOf(input.env) },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      detached: true,
    });
  } catch (error: unknown) {
    return { how: "notStarted", code: undefined, said: String(error) };
  }
  const pipes = [captureOf(child.stdout), captureOf(child.stderr)];
  const how = await firstEnd(child, input);
  let code: number | undefined;
  if (how === "exited") {
    code = await child.exited;
    await Promise.race([Promise.all(pipes.map((pipe) => pipe.ended)), Bun.sleep(DRAIN_MS)]);
  } else {
    killGroup(child);
  }
  for (const pipe of pipes) {
    pipe.stop();
  }
  return { how, code, said: pipes.map((pipe) => pipe.text()).join("") };
}

export type { ChildEnd };
export { runChild };
