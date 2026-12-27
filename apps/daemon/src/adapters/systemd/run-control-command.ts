import { sayOnStderr } from "@seatd/host/stderr/say-on-stderr";

/** A control command's output stops being read, and the command is killed, past this many bytes. */
const MAX_OUTPUT_BYTES = 262_144;
/** After a command exits, how long its output pipes get to reach their end before the capture is given up. */
const DRAIN_DEADLINE_MS = 2000;
/**
 * How long a read still waits after the capture was given up and its reader cancelled, past which the ask answers
 * from what the capture holds. Bun was seen on the Macs' check machines (arm64, in the check container) leaving a
 * pipe's end untold of past the drain and a cancelled read unsettled, which would hold the ask forever.
 */
const CANCEL_GRACE_MS = 500;
/**
 * How long the exit is still waited for past the command's own timeout, past which the kill the timeout sent is
 * answered without it. The timeout kills with SIGKILL, so the answer is the one the exit would have carried.
 */
const EXIT_MARGIN_MS = 250;

/**
 * What one output pipe held when its reading stopped. `ended` is the only state that means every
 * byte the command wrote was read: a read that threw is `failed`, and a pipe that was still open
 * when its capture was given up is `abandoned`.
 */
interface Capture {
  readonly chunks: Uint8Array[];
  bytes: number;
  state: "open" | "ended" | "failed" | "abandoned";
  failureReason?: string | undefined;
}

const EXPECTED_CANCEL_CODES: ReadonlySet<string> = new Set([
  "EBADF",
  "EPIPE",
  "ECANCELED",
  "ERR_STREAM_ALREADY_FINISHED",
]);

function isAlreadyClosedCancelError(error: unknown): boolean {
  if (error instanceof TypeError) {
    return true;
  }
  return (
    error instanceof Error &&
    "code" in error &&
    typeof error.code === "string" &&
    EXPECTED_CANCEL_CODES.has(error.code)
  );
}

/**
 * The two things `readAll` and the giving-up ask of a pipe's reader. Bun's reader is not the DOM's, so both are
 * matched by shape.
 */
interface PipeReader {
  read(): Promise<
    | { readonly done: false; readonly value: Uint8Array }
    | { readonly done: true; readonly value?: Uint8Array | undefined }
  >;
  cancel(): Promise<void>;
  releaseLock?(): void;
}

async function readAll(reader: PipeReader, capture: Capture): Promise<void> {
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (value) {
        capture.chunks.push(value);
        capture.bytes += value.length;
      }
    }
    // A reader cancelled by the caller also reports done, and that is not the end of the pipe.
    if (capture.state === "open") {
      capture.state = "ended";
    }
  } catch (error) {
    if (capture.state === "open") {
      capture.state = "failed";
      capture.failureReason = messageOf(error);
    }
  } finally {
    try {
      reader.releaseLock?.();
    } catch (releaseError) {
      if (!isAlreadyClosedCancelError(releaseError)) {
        sayOnStderr(`seatd: releasing control command pipe reader failed: ${messageOf(releaseError)}`);
      }
    }
  }
}

function decode(chunks: readonly Uint8Array[]): string {
  if (chunks.length === 0) {
    return "";
  }
  if (chunks.length === 1) {
    return new TextDecoder().decode(chunks[0]);
  }
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.length;
  }
  return new TextDecoder().decode(joined);
}

/** The text of a thrown value: an Error's message, or the value as a string. */
function messageOf(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

/** Why a pipe's capture is not the command's whole output, or undefined when it is. */
function whyIncomplete(name: "stdout" | "stderr", capture: Capture): string | undefined {
  // Past the cap the stream is ended early, and the command may have exited before the kill landed.
  if (capture.bytes > MAX_OUTPUT_BYTES) {
    return `${name} passed the ${MAX_OUTPUT_BYTES} byte cap`;
  }
  if (capture.state === "failed") {
    if (capture.failureReason !== undefined && capture.failureReason.length > 0) {
      return `${name} could not be read to its end: ${capture.failureReason}`;
    }
    return `${name} could not be read to its end`;
  }
  if (capture.state === "abandoned") {
    return `${name} was still open ${DRAIN_DEADLINE_MS} ms after the command exited`;
  }
  return undefined;
}

/** One pipe's reader and the capture its bytes land in, while the reading runs. */
interface PipeCapture {
  readonly reader: PipeReader;
  readonly capture: Capture;
}

function cancelOpenPipes(pipes: readonly [PipeCapture, PipeCapture]): void {
  for (const { capture } of pipes) {
    if (capture.state === "open") {
      capture.state = "abandoned";
    }
  }
  for (const { reader, capture } of pipes) {
    if (capture.state === "abandoned") {
      void reader.cancel().catch((error: unknown) => {
        if (!isAlreadyClosedCancelError(error)) {
          capture.state = "failed";
          capture.failureReason = messageOf(error);
        }
      });
    }
  }
}

function killTimedOutSubprocess(subprocess: Bun.Subprocess<"ignore", "pipe", "pipe">): void {
  try {
    subprocess.kill("SIGKILL");
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) {
      sayOnStderr(`seatd: killing timed-out control command failed: ${messageOf(error)}`);
    }
  }
}

/**
 * Waits the drain window for the pipes to end, gives the pipes that never ended up, cancels their readers, and
 * gives the cancelled reads a grace to settle in — the capture is answered from whatever it holds past it, so a
 * runtime that never settles a cancelled read delays the caller by the grace, never past it.
 */
async function drainedOrGivenUp(
  pipes: readonly [PipeCapture, PipeCapture],
  reading: Promise<unknown>,
): Promise<void> {
  let deadline: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    reading,
    new Promise<void>((resolve) => {
      deadline = setTimeout(resolve, DRAIN_DEADLINE_MS);
    }),
  ]);
  clearTimeout(deadline);
  cancelOpenPipes(pipes);
  let cancelDeadline: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    reading,
    new Promise<void>((resolve) => {
      cancelDeadline = setTimeout(resolve, CANCEL_GRACE_MS);
    }),
  ]);
  clearTimeout(cancelDeadline);
}

export type ControlOutcome =
  /** The command ended on its own and all of its output was captured. */
  | { readonly kind: "exited"; readonly code: number; readonly stdout: string; readonly stderr: string }
  /** The timeout, the output cap or someone else killed it. `signal` is the signal's name. */
  | { readonly kind: "killed"; readonly signal: string }
  /**
   * The command ended on its own but its output was not captured whole, so none of the output is
   * trusted. The output passed the cap before the kill landed, a read failed, or a pipe stayed open
   * after the command exited. `reason` says which. `code` is still the command's exit code, so a
   * caller that decides by the code alone may use it, and one that reads the output must not.
   */
  | { readonly kind: "incomplete"; readonly code: number; readonly reason: string }
  | { readonly kind: "notStarted"; readonly reason: string };

export interface ControlCommand {
  readonly argv: readonly string[];
  /** The command's whole environment. When absent it inherits the daemon's. */
  readonly env?: Readonly<Record<string, string>> | undefined;
  /** After this long the command is sent SIGKILL. */
  readonly timeoutMs: number;
}

/**
 * Runs one of the binaries the systemd adapter drives (`systemd-run`, `systemctl`,
 * `systemd-notify`) with no stdin and its output captured, and says how it ended. A command that
 * outlives its timeout or floods its output is killed with SIGKILL, so a hung one cannot stall a
 * seat's scope settlement or the daemon's start (`pty/Lifecycle.kt:489-491`). Output is only ever
 * reported whole: a command that exits on its own with a cut-short capture is `incomplete`, never
 * `exited`. It never throws, and none of its waits is unbounded: the exit is answered past the
 * timeout's kill plus a margin, and a capture given up is answered past a grace, so a runtime that
 * loses the end of a pipe or the settling of a cancel (seen in the Macs' check container) delays
 * the ask, never hangs it.
 */
export async function runControlCommand(command: ControlCommand): Promise<ControlOutcome> {
  let subprocess: Bun.Subprocess<"ignore", "pipe", "pipe">;
  const environment: { env?: Record<string, string> } = {};
  if (command.env !== undefined) {
    environment.env = { ...command.env };
  }
  try {
    subprocess = Bun.spawn({
      cmd: [...command.argv],
      ...environment,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: command.timeoutMs,
      killSignal: "SIGKILL",
      maxBuffer: MAX_OUTPUT_BYTES,
    });
  } catch (error) {
    return { kind: "notStarted", reason: messageOf(error) };
  }
  const pipes: readonly [PipeCapture, PipeCapture] = [
    { reader: subprocess.stdout.getReader(), capture: { chunks: [], bytes: 0, state: "open" } },
    { reader: subprocess.stderr.getReader(), capture: { chunks: [], bytes: 0, state: "open" } },
  ];
  const reading = Promise.all(pipes.map(({ reader, capture }) => readAll(reader, capture)));
  let exitDeadline: ReturnType<typeof setTimeout> | undefined;
  const ended = await Promise.race([
    subprocess.exited.then(
      () => true,
      (error: unknown) => {
        sayOnStderr(`seatd: control command exit wait failed: ${messageOf(error)}`);
        return false;
      },
    ),
    new Promise<false>((resolve) => {
      exitDeadline = setTimeout(() => resolve(false), command.timeoutMs + EXIT_MARGIN_MS);
    }),
  ]);
  clearTimeout(exitDeadline);
  if (!ended) {
    // The timeout killed the command with SIGKILL, so its ending is not in question; only the telling of it never
    // came. Answer the kill rather than hold the caller past every deadline the ask has.
    killTimedOutSubprocess(subprocess);
    cancelOpenPipes(pipes);
    return { kind: "killed", signal: "SIGKILL" };
  }
  await drainedOrGivenUp(pipes, reading);
  const { signalCode, exitCode } = subprocess;
  if (signalCode !== null) {
    return { kind: "killed", signal: String(signalCode) };
  }
  const code = exitCode ?? -1;
  const reason = whyIncomplete("stdout", pipes[0].capture) ?? whyIncomplete("stderr", pipes[1].capture);
  if (reason !== undefined) {
    return { kind: "incomplete", code, reason };
  }
  return {
    kind: "exited",
    code,
    stdout: decode(pipes[0].capture.chunks),
    stderr: decode(pipes[1].capture.chunks),
  };
}
