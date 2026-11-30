import type { GridSize } from "#kernel/grid-size.ts";
import type { Cleanups } from "./_cleanups.ts";
import type { BootedDaemon, Recording } from "./_harness.ts";

const attachMainPath = Bun.fileURLToPath(new URL("../../cli/src/main.ts", import.meta.url));

/** How far each look of a wait moves the daemon's manual clock, and how long it yields to real I/O. */
const CLOCK_SLICE_MS = 5;
const POLL_MS = 10;
const RESIZE_WAIT_MS = 3000;
/** How long a detach waits for the child to exit before it kills it. */
const DETACH_LIMIT_MS = 2000;
/** What a detach answers when the child did not exit in time. */
const DID_NOT_EXIT = -1;
const SIGKILL_NUMBER = 9;
/** The root and attach's own variables come from the test alone, under both their names below. */
const OWN_NAMES = new Set([
  "SEATD_ROOT",
  "TORAD_ATTACH_PREFIX",
  "SEATD_ATTACH_PREFIX",
  "TORAD_ATTACH_SIZE_FILE",
]);

type AttachProcess = Bun.Subprocess<"pipe", "pipe", "pipe">;

interface SpawnAttachOptions {
  readonly seat: string;
  readonly mode: "raw" | "viewport";
  readonly homeDir: string;
  readonly token: string;
}

interface DriveResizeOptions {
  readonly attach: AttachChild;
  readonly size: GridSize;
  readonly seat: string;
  readonly recording: Recording;
  readonly daemon: BootedDaemon;
}

/** One stream of the child, read into text as it arrives. */
interface TextPump {
  text(): string;
  stop(): void;
}

/** The environment the child gets: this process's, less the attach variables, plus the test's own. */
function attachEnvironment(options: SpawnAttachOptions, sizeFile: string): Record<string, string> {
  const envEntries: [string, string][] = [];
  for (const [key, entryValue] of Object.entries(process.env)) {
    if (entryValue !== undefined && !OWN_NAMES.has(key)) {
      envEntries.push([key, entryValue]);
    }
  }
  envEntries.push(["TORAD_FLEET_ROOT", options.homeDir]);
  envEntries.push(["SEATD_ATTACH_TOKEN", options.token]);
  envEntries.push(["TORAD_ATTACH_TOKEN", options.token]);
  envEntries.push(["SEATD_ATTACH_SIZE_FILE", sizeFile]);
  envEntries.push(["COLUMNS", "80"]);
  envEntries.push(["LINES", "24"]);
  return Object.fromEntries(envEntries);
}

function attachFlagOf(mode: SpawnAttachOptions["mode"]): "--raw" | "--safe" {
  if (mode === "raw") {
    return "--raw";
  }
  return "--safe";
}

/** Reads the stream into text until it ends or `stop` is called. Unexpected read errors are reported to stderr. */
function pumpText(stream: ReadableStream<Uint8Array>, decoder: TextDecoder): TextPump {
  const reader = stream.getReader();
  const state: { isReading: boolean; text: string } = { isReading: true, text: "" };
  const pumping = async (): Promise<void> => {
    try {
      while (state.isReading) {
        const result = await reader.read();
        if (result.done) {
          break;
        }
        state.text += decoder.decode(result.value, { stream: true });
      }
    } catch (error: unknown) {
      if (state.isReading) {
        process.stderr.write(`attach-child stream read failed: ${String(error)}\n`);
      }
    }
  };
  void pumping().catch((error: unknown) => {
    process.stderr.write(`attach-child stream pump failed: ${String(error)}\n`);
  });
  return {
    text: (): string => state.text,
    stop: (): void => {
      state.isReading = false;
      try {
        void reader.cancel().catch((error: unknown) => {
          process.stderr.write(`attach-child stream cancel failed: ${String(error)}\n`);
        });
      } catch (error: unknown) {
        process.stderr.write(`attach-child stream cancel threw: ${String(error)}\n`);
      }
    },
  };
}

/** Polls until `isDone` holds or the time runs out, advancing the daemon's clock between looks. */
async function waitUntil(isDone: () => boolean, daemon: BootedDaemon, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!isDone() && Date.now() < deadline) {
    daemon.root.clock.advance(CLOCK_SLICE_MS);
    await Bun.sleep(POLL_MS);
  }
}

function isProcessGone(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ESRCH";
}

function isClosedPipe(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error.code === "EPIPE" || error.code === "EBADF" || error.code === "ECONNRESET")
  );
}

async function detachChild(attachHandle: AttachChild): Promise<number> {
  await writeToChild(attachHandle, "\x01d");
  const exited = await Promise.race([
    attachHandle.child.exited,
    Bun.sleep(DETACH_LIMIT_MS).then(() => DID_NOT_EXIT),
  ]);
  if (exited === DID_NOT_EXIT) {
    try {
      attachHandle.child.kill(SIGKILL_NUMBER);
    } catch (error: unknown) {
      if (!isProcessGone(error)) {
        throw error;
      }
    }
    return DID_NOT_EXIT;
  }
  return exited;
}

interface WaitOptions {
  readonly timeoutMs: number;
  /** The daemon whose manual clock is advanced between looks. */
  readonly daemon?: BootedDaemon;
}

/** What a test needs of a running `seatd-attach` child: its output so far, and the way to stop reading it. */
export interface AttachChild {
  readonly child: AttachProcess;
  readonly sizeFile: string;
  readonly stdoutText: string;
  readonly stderrText: string;
  stopReading(): void;
}

export const OUTPUT_WAIT_MS = 3000;

export async function spawnAttach(options: SpawnAttachOptions): Promise<AttachChild> {
  const sizeFile = `/tmp/seatd-attach-size-${crypto.randomUUID()}`;
  await Bun.write(sizeFile, "80 24");

  const child = Bun.spawn([process.execPath, attachMainPath, attachFlagOf(options.mode), options.seat], {
    env: attachEnvironment(options, sizeFile),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const decoder = new TextDecoder();
  const stdout = pumpText(child.stdout, decoder);
  const stderr = pumpText(child.stderr, decoder);

  return {
    child,
    sizeFile,
    get stdoutText(): string {
      return stdout.text();
    },
    get stderrText(): string {
      return stderr.text();
    },
    stopReading: (): void => {
      stdout.stop();
      stderr.stop();
    },
  };
}

/** Polls until the child's output holds `substring`, advancing the daemon's clock if one is given. */
export async function waitForSubstring(
  getText: () => string,
  substring: string,
  options: WaitOptions,
): Promise<boolean> {
  const { timeoutMs, daemon } = options;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (getText().includes(substring)) {
      return true;
    }
    if (daemon !== undefined) {
      daemon.root.clock.advance(CLOCK_SLICE_MS);
    }
    await Bun.sleep(POLL_MS);
  }
  return getText().includes(substring);
}

/**
 * Resizes the attach child's terminal the way a terminal does: the new size where the child reads it,
 * then SIGWINCH. Returns once the seat's PTY was set to that size, which the recording launcher sees,
 * or the time ran out; the caller's expectation on the recording says which.
 */
export async function driveResize(options: DriveResizeOptions): Promise<void> {
  await Bun.write(options.attach.sizeFile, `${options.size.cols} ${options.size.rows}`);
  process.kill(options.attach.child.pid, "SIGWINCH");
  await waitUntil(
    () =>
      options.recording
        .resizesOf(options.seat)
        .some((size) => size.cols === options.size.cols && size.rows === options.size.rows),
    options.daemon,
    RESIZE_WAIT_MS,
  );
}

export async function writeToChild(attachHandle: AttachChild, text: string): Promise<void> {
  const { stdin } = attachHandle.child;
  stdin.write(text);
  try {
    await stdin.flush();
  } catch (error: unknown) {
    if (!isClosedPipe(error)) {
      throw error;
    }
  }
}

/** Detaches the child with the attach prefix and `d`, stops reading it, and removes its size file. */
export async function finishAttach(attachHandle: AttachChild): Promise<number> {
  const exitCode = await detachChild(attachHandle);
  attachHandle.stopReading();
  await Bun.spawn(["rm", "-f", attachHandle.sizeFile]).exited;
  return exitCode;
}

/** After the test, if it did not get to `finishAttach`: stops reading, kills the child, removes the file. */
export function cleanUpAttach(cleanups: Cleanups, attachHandle: AttachChild): void {
  cleanups.add(async () => {
    attachHandle.stopReading();
    if (attachHandle.child.exitCode === null && attachHandle.child.signalCode === null) {
      try {
        attachHandle.child.kill(SIGKILL_NUMBER);
      } catch (error: unknown) {
        if (!isProcessGone(error)) {
          throw error;
        }
      }
    }
    await Bun.spawn(["rm", "-f", attachHandle.sizeFile]).exited;
  });
}

/** Runs `seatd-attach` once with these arguments and a fleet root that holds nothing, to see how it refuses. */
export async function runAttachAlone(
  args: readonly string[],
  fleetRoot: string,
): Promise<{ readonly exitCode: number; readonly stderr: string }> {
  const env = Object.fromEntries([["TORAD_FLEET_ROOT", fleetRoot]]);
  const child = Bun.spawn([process.execPath, attachMainPath, ...args], {
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stderr] = await Promise.all([
    child.exited,
    new Response(child.stderr).text(),
    new Response(child.stdout).text(),
  ]);
  return { exitCode, stderr };
}
