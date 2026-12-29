import type { GridSize } from "#kernel/grid-size.ts";
import type { Cleanups } from "./_cleanups.ts";
import type { BootedDaemon } from "./_harness.ts";
import type { Recording } from "./_recorded-process.ts";

const attachMainPath = Bun.fileURLToPath(new URL("../../cli/src/main.ts", import.meta.url));

/** How far each look of a wait moves the daemon's manual clock, and how long it yields to real I/O. */
const CLOCK_SLICE_MS = 5;
const POLL_MS = 10;
const OUTPUT_WAIT_MS = 3000;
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

/** Reads the stream into text until it ends or `stop` is called. A read error is reported to stderr. */
function pumpText(stream: ReadableStream<Uint8Array>): TextPump {
  const decoder = new TextDecoder();
  const reader = stream.getReader();
  let text = "";
  const pumping = async (): Promise<void> => {
    for (let read = await reader.read(); !read.done; read = await reader.read()) {
      text += decoder.decode(read.value, { stream: true });
    }
  };
  void pumping().catch((error: unknown) => {
    process.stderr.write(`attach-child stream read failed: ${String(error)}\n`);
  });
  return {
    text: (): string => text,
    stop: (): void => {
      void reader.cancel().catch((error: unknown) => {
        process.stderr.write(`attach-child stream cancel failed: ${String(error)}\n`);
      });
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
    attachHandle.child.kill(SIGKILL_NUMBER);
    return DID_NOT_EXIT;
  }
  return exited;
}

/** What a test needs of a running `seatd-attach` child: its output so far, and the way to stop reading it. */
export interface AttachChild {
  readonly child: AttachProcess;
  readonly sizeFile: string;
  readonly stdoutText: string;
  readonly stderrText: string;
  stopReading(): void;
}

export async function spawnAttach(options: SpawnAttachOptions): Promise<AttachChild> {
  const sizeFile = `/tmp/seatd-attach-size-${crypto.randomUUID()}`;
  await Bun.write(sizeFile, "80 24");

  const child = Bun.spawn([process.execPath, attachMainPath, attachFlagOf(options.mode), options.seat], {
    env: attachEnvironment(options, sizeFile),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdout = pumpText(child.stdout);
  const stderr = pumpText(child.stderr);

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

/** Whether the child's output came to hold `substring` in time, the daemon's clock advanced between looks. */
export async function waitForSubstring(
  getText: () => string,
  substring: string,
  options: { readonly daemon: BootedDaemon },
): Promise<boolean> {
  const isShown = (): boolean => getText().includes(substring);
  await waitUntil(isShown, options.daemon, OUTPUT_WAIT_MS);
  return isShown();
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
      attachHandle.child.kill(SIGKILL_NUMBER);
    }
    await Bun.spawn(["rm", "-f", attachHandle.sizeFile]).exited;
  });
}
