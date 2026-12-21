import { type EncodedFrame, encodeHello } from "@seatd/holder-protocol/holder-encoders";
import { createHolderFrameDecoder } from "@seatd/holder-protocol/holder-frames";
import type { HolderMessage } from "@seatd/holder-protocol/holder-messages.types";
import { HOLDER_PROTOCOL_VERSION } from "@seatd/holder-protocol/holder-protocol";
import { readHolderFrame } from "@seatd/holder-protocol/holder-readers";

/*
 * A real holder, started by its own `main.ts` on a root of its own under /tmp, and a controller that drives it
 * over its real socket, as the feature daemon will.
 */

const MAIN = `${import.meta.dir}/../src/main.ts`;

async function _collect(
  stream: ReadableStream<Uint8Array>,
  sink: { text: string; wake(): void },
): Promise<void> {
  const decoder = new TextDecoder();
  for await (const chunk of stream) {
    sink.text += decoder.decode(chunk, { stream: true });
    sink.wake();
  }
}

interface ControllerState {
  readonly messages: HolderMessage[];
  /** Why each frame the holder wrote that does not read did not, so a test fails on it rather than waits. */
  readonly unreadable: string[];
  readonly waiters: (() => void)[];
}

function _wakeAll(state: ControllerState): void {
  for (const wake of state.waiters.splice(0)) {
    wake();
  }
}

function _read(
  state: ControllerState,
  bytes: Uint8Array,
  decoder: ReturnType<typeof createHolderFrameDecoder>,
): void {
  const pushed = decoder.push(bytes);
  for (const frame of pushed.frames) {
    const read = readHolderFrame(frame);
    if (!read.ok) {
      state.unreadable.push(`${read.error.frameKind}: ${read.error.reason}`);
    } else if (read.value !== undefined) {
      state.messages.push(read.value);
    }
  }
  _wakeAll(state);
}

/**
 * A holder outlives the process that started it by design, so a test run that ends before the holder's own cleanup
 * runs would leave it running, a child of nothing. A test's cleanup can be skipped: Bun skips the cleanups registered
 * after one that fails, a suite's holder started in `beforeAll` has no test to end with, and a test run emits no
 * `exit` to end children at. So each holder gets a reaper: a shell whose stdin this process holds open. Once this
 * process has gone, the pipe closes and the reaper ends the holder if it is still the same process. The holder's
 * start, read while it is still this process's child and so cannot yet be another process, tells it apart from a
 * later process given its pid; `ps` shows a start to the second. When the holder ends first, its reaper is let go and
 * ends nothing.
 */
const REAPER = `pid=$1
start=$2
cat >/dev/null
same() { now=$(ps -o lstart= -p "$pid" 2>/dev/null | sed 's/[[:space:]]*$//'); [ -n "$now" ] && [ "$now" = "$start" ]; }
same || exit 0
kill -TERM "$pid" 2>/dev/null
tries=0
while same && [ "$tries" -lt 20 ]; do sleep 0.1; tries=$((tries + 1)); done
same && kill -KILL "$pid" 2>/dev/null
exit 0`;

/** The start `ps` shows for `pid`, empty when no process has it. */
function startShown(pid: number): string {
  const shown = Bun.spawnSync(["ps", "-o", "lstart=", "-p", String(pid)], {
    stdout: "pipe",
    stderr: "ignore",
  });
  return shown.stdout.toString().trimEnd();
}

/** Once the holder has ended, closes its reaper's stdin, which lets the reaper go without its ending anything. */
async function letGoOnceEnded(
  exited: Promise<number>,
  reaper: { readonly stdin: Bun.FileSink },
): Promise<void> {
  await exited;
  await reaper.stdin.end();
}

/**
 * Starts the reaper for `holder`, and lets it go once the holder has ended. A holder that has ended already needs
 * none; one whose reaper cannot start is ended here, so it is never left with no owner.
 */
function reapWithThisRun(holder: Bun.Subprocess): void {
  const start = startShown(holder.pid);
  if (holder.exitCode !== null || holder.signalCode !== null || start.length === 0) {
    return;
  }
  let reaper: Bun.Subprocess<"pipe", "ignore", "ignore">;
  try {
    reaper = Bun.spawn(["/bin/sh", "-c", REAPER, "reaper", String(holder.pid), start], {
      stdin: "pipe",
      stdout: "ignore",
      stderr: "ignore",
    });
  } catch (error: unknown) {
    holder.kill("SIGKILL");
    throw new Error(`the holder's reaper did not start, so the holder was ended: ${String(error)}`, {
      cause: error,
    });
  }
  reaper.unref();
  letGoOnceEnded(holder.exited, reaper).catch((error: unknown): void => {
    process.stderr.write(`a holder's reaper could not be let go: ${String(error)}\n`);
  });
}

/** How long a holder has to say it listens, and a controller to see what a test waits for. */
export const WAIT_MS = 8000;

/** Fails with `what` when `promise` has not settled in `WAIT_MS`. */
export function within<T>(promise: Promise<T>, what: string): Promise<T> {
  return new Promise<T>((settle: (value: T) => void, fail: (reason: Error) => void): void => {
    const timer = setTimeout((): void => fail(new Error(`timed out waiting for ${what}`)), WAIT_MS);
    promise.then(
      (value: T): void => {
        clearTimeout(timer);
        settle(value);
      },
      (reason: unknown): void => {
        clearTimeout(timer);
        fail(new Error(`failed waiting for ${what}: ${String(reason)}`));
      },
    );
  });
}

/** One holder process and its root. */
export interface RunningHolder {
  readonly root: string;
  readonly socketPath: string;
  readonly exited: Promise<number>;
  /** The holder's log lines so far, which are JSON. */
  logs(): string;
  token(): Promise<string>;
  signal(signal: "SIGTERM" | "SIGINT" | "SIGKILL"): void;
}

/**
 * Starts `main.ts` on `root`, or the entry `options.entry` names, such as a test-only composition. Settles once it
 * logs that it listens, or when it exits first.
 */
export async function startHolder(
  root: string,
  options: { readonly entry?: string } = {},
): Promise<RunningHolder> {
  const sink = { text: "", wake: (): void => undefined };
  const holder = Bun.spawn({
    cmd: [process.execPath, options.entry ?? MAIN],
    env: Object.fromEntries([
      ["SEATD_ROOT", root],
      ["PATH", "/usr/bin:/bin"],
    ]),
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
  });
  reapWithThisRun(holder);
  const listening = new Promise<void>((settle: () => void): void => {
    sink.wake = (): void => {
      if (sink.text.includes("the holder is listening")) {
        settle();
      }
    };
  });
  void _collect(holder.stderr, sink).catch((error: unknown): void => {
    sink.text += `\n[stderr collection failed: ${String(error)}]\n`;
    sink.wake();
  });
  await within(Promise.race([listening, holder.exited]), "the holder to listen");
  return {
    root,
    socketPath: `${root}/holder.sock`,
    exited: holder.exited,
    logs: (): string => sink.text,
    token: (): Promise<string> => Bun.file(`${root}/holder.token`).text(),
    signal: (signal: "SIGTERM" | "SIGINT" | "SIGKILL"): void => holder.kill(signal),
  };
}

/** A controller on a real socket: what it read, in order, and a way to wait for the next message it wants. */
export interface TestController {
  readonly messages: HolderMessage[];
  /** Settles once the holder has closed the connection. */
  readonly closed: Promise<void>;
  send(frame: EncodedFrame): void;
  /** The first message read, from the one at `from` on, that `matches` accepts. */
  waitFor(matches: (message: HolderMessage) => boolean, from?: number): Promise<HolderMessage>;
  close(): void;
}

/** Connects to the holder's socket. Says nothing: a test sends its own `hello`, or calls `controllerOf`. */
export async function connect(socketPath: string): Promise<TestController> {
  const state: ControllerState = { messages: [], unreadable: [], waiters: [] };
  const decoder = createHolderFrameDecoder();
  let settleClosed: () => void = (): void => undefined;
  const closed = new Promise<void>((settle: () => void): void => {
    settleClosed = settle;
  });
  const socket = await Bun.connect({
    unix: socketPath,
    socket: {
      data: (_socket: Bun.Socket<undefined>, bytes: Uint8Array): void => _read(state, bytes, decoder),
      close: (): void => {
        settleClosed();
        _wakeAll(state);
      },
      error: (): void => settleClosed(),
    },
  });
  const waitFor = async (matches: (message: HolderMessage) => boolean, from = 0): Promise<HolderMessage> => {
    for (;;) {
      if (state.unreadable.length > 0) {
        throw new Error(`the holder wrote frames that do not read: ${state.unreadable.join("; ")}`);
      }
      const found = state.messages.slice(from).find(matches);
      if (found !== undefined) {
        return found;
      }
      await new Promise<void>((wake: () => void): void => {
        state.waiters.push(wake);
      });
    }
  };
  return {
    messages: state.messages,
    closed,
    send: (frame: EncodedFrame): void => {
      if (!frame.ok) {
        throw new Error("a test frame was too large to encode");
      }
      socket.write(frame.value);
    },
    waitFor: (matches: (message: HolderMessage) => boolean, from?: number): Promise<HolderMessage> =>
      within(waitFor(matches, from), "a message from the holder"),
    close: (): void => {
      socket.end();
    },
  };
}

/** Connects with the root's token, and settles once the holder has handed every held terminal over. */
export async function controllerOf(holder: RunningHolder): Promise<TestController> {
  const controller = await connect(holder.socketPath);
  controller.send(
    encodeHello({ protocol: HOLDER_PROTOCOL_VERSION, token: await holder.token(), capabilities: [] }),
  );
  await controller.waitFor((message: HolderMessage): boolean => message.kind === "heldEnd");
  return controller;
}

/** Every byte the `data` frames of terminal `id` carried, or its `replayData` frames', as text. */
export function outputOf(
  messages: readonly HolderMessage[],
  of: { readonly id: number; readonly kind?: "data" | "replayData" },
): string {
  const decoder = new TextDecoder();
  const kind = of.kind ?? "data";
  return messages
    .map((message: HolderMessage): string => {
      if (message.kind === kind && message.id === of.id) {
        return decoder.decode(message.bytes);
      }
      return "";
    })
    .join("");
}

/** A fresh folder under /tmp for one test's root, and its removal. */
export function freshHome(): { readonly root: string; remove(): Promise<number> } {
  const dir = `/tmp/seatd-holder-e2e-${crypto.randomUUID()}`;
  return { root: `${dir}/root`, remove: (): Promise<number> => Bun.spawn(["rm", "-rf", dir]).exited };
}
