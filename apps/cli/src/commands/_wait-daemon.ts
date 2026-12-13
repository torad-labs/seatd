import { createSeatdClient } from "@seatd/client/seatd-client";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import { encodeFrame, FrameDecoder } from "@seatd/protocol/frame-codec";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import type { Output } from "../cli/cli-environment.types.ts";
import type { CommandContext } from "../cli/command-context.types.ts";
import { PLAIN_LOOKS } from "../style/look.policy.ts";
import { waitCommand } from "./wait.handler.ts";
import type { WaitClock } from "./wait-wake.service.ts";

/**
 * The stand-in daemon `seatd wait` runs against over a real unix socket: it answers the handshake, the subscribe
 * and each status with the seat's state of the moment, counts the status reads, and sends the subscriber the events
 * a test pushes.
 */

const TOKEN_LEN = 64;
const SHORT_ID_LEN = 8;
const TOKEN = "b".repeat(TOKEN_LEN);

const HELLO_REPLY: JsonValue = {
  ok: true,
  result: {
    authenticated: true,
    protocolVersion: 1,
    capabilities: ["seat-status"],
    writeEnc: ["latin1", "base64"],
  },
};

type SeatState = "working" | "waiting" | "idle" | "dead";

function sendFrame(socket: Bun.Socket<undefined>, payload: JsonValue): void {
  const encoded = encodeFrame(payload);
  if (encoded.ok) {
    socket.write(encoded.value);
  }
}

/** What a daemon that assesses activity adds: its own state, `unknown` included, beside the legacy word. */
type SeatEvidence = SeatState | "unknown";

function evidenceFrame(state: SeatEvidence): JsonObject {
  return {
    state,
    reason: "test evidence",
    coverage: "tree",
    sampledAt: 2000,
    processCount: 1,
    cpuDeltaTicks: null,
    terminalInputCount: 0,
    uncertainties: [],
  };
}

function statusFrame(options: {
  readonly state: SeatState;
  readonly evidence: SeatEvidence | undefined;
  readonly replyText: string;
}): JsonObject {
  const { state, evidence, replyText } = options;
  let process: JsonObject = { pid: 1010, hasExited: false, exitCode: null, signal: null };
  if (state === "dead") {
    process = { pid: 1010, hasExited: true, exitCode: 0, signal: null };
  }
  let activity: JsonObject = { state, source: "profile", observedAt: 2000, lastOutputAt: 1900 };
  if (evidence !== undefined) {
    activity = { ...activity, evidence: evidenceFrame(evidence) };
  }
  return {
    seat: "worker",
    process,
    processSource: "process",
    screen: { hash: "abcd" },
    screenSource: "screen",
    episode: { label: "ep-1", startedAt: 1000 },
    episodeSource: "episode",
    declaration: { provider: "claude", workDir: "/work", model: "sonnet", effort: "high" },
    declarationSource: "declaration",
    lastAssistant: { text: replyText, source: "transcript" },
    activity,
  };
}

interface WaitRig {
  readonly socketPath: string;
  /** How many status reads the daemon has answered. */
  statusReads(): number;
  pushEvent(event: string): void;
  setState(next: SeatState, reply?: string): void;
  /** The assessed state beside the legacy one, as a daemon with activity evidence sends it; undefined as an older one sends none. */
  setEvidence(next: SeatEvidence | undefined): void;
  stop(): void;
}

function startWaitDaemon(): WaitRig {
  const socketPath = `${Bun.env.TMPDIR ?? "/tmp"}/seatd-wait-${crypto.randomUUID().slice(0, SHORT_ID_LEN)}.sock`;
  const decoder = new FrameDecoder();
  let state: SeatState = "working";
  let evidence: SeatEvidence | undefined;
  let reply = "";
  let statusCount = 0;
  let subscriber: Bun.Socket<undefined> | undefined;
  const answer = (socket: Bun.Socket<undefined>, request: JsonObject): void => {
    if (typeof request.token === "string") {
      sendFrame(socket, HELLO_REPLY);
    } else if (request.verb === "subscribe") {
      subscriber = socket;
      sendFrame(socket, { ok: true, result: { subscribed: true, seat: "worker" } });
    } else if (request.verb === "status") {
      statusCount += 1;
      sendFrame(socket, { ok: true, result: statusFrame({ state, evidence, replyText: reply }) });
    }
  };
  const listener = Bun.listen({
    unix: socketPath,
    socket: {
      binaryType: "uint8array",
      data(socket: Bun.Socket<undefined>, chunk: Uint8Array): void {
        for (const frame of decoder.push(chunk).frames) {
          if (frame.kind === "payload" && isJsonObjectValue(frame.payload)) {
            answer(socket, frame.payload);
          }
        }
      },
    },
  });
  return {
    socketPath,
    statusReads: () => statusCount,
    pushEvent: (event: string): void => {
      if (subscriber !== undefined) {
        sendFrame(subscriber, { type: "event", event, seat: "worker" });
      }
    },
    setState: (next: SeatState, nextReply = ""): void => {
      state = next;
      reply = nextReply;
    },
    setEvidence: (next: SeatEvidence | undefined): void => {
      evidence = next;
    },
    stop: (): void => {
      listener.stop(true);
    },
  };
}

async function runWaitAgainst(
  rig: WaitRig,
  options: {
    readonly until: readonly ("idle" | "waiting" | "working" | "dead")[];
    readonly timeoutMs: number | undefined;
    readonly clock?: WaitClock;
  },
): Promise<{ readonly code: number; readonly out: string[] }> {
  const connected = await createSeatdClient({ socketPath: rig.socketPath, token: TOKEN });
  if (!connected.ok) {
    throw new Error(connected.error.reason);
  }
  const client = connected.value;
  const out: string[] = [];
  const output: Output = {
    out: (line: string): void => {
      out.push(line);
    },
    err: (): void => undefined,
  };
  const context: CommandContext = {
    client,
    report: { command: "wait", isJson: true, output, looks: PLAIN_LOOKS, subject: "worker" },
    environment: { env: {}, cwd: "/work", isStdinTty: false, output, readStdin: () => Promise.resolve("") },
  };
  try {
    const command = {
      name: "wait",
      seat: "worker",
      until: options.until,
      timeoutMs: options.timeoutMs,
    } as const;
    const code = await waitCommand(command, context, options.clock);
    return { code, out };
  } finally {
    client.close();
  }
}

/**
 * A clock that moves only when the test fires its next sleep, so a recheck or a burst window ends exactly when the
 * test says and never by itself.
 */
interface ManualClock {
  readonly clock: WaitClock;
  /** Waits until the command sleeps, then ends that sleep. */
  fireNextSleep(): Promise<void>;
  sleeping(): number;
}

function manualClock(): ManualClock {
  let nowMs = 0;
  const sleepers = new Set<{ readonly atMs: number; wake(): void }>();
  const clock: WaitClock = {
    now: (): number => nowMs,
    sleep: (ms: number): { readonly done: Promise<void>; cancel(): void } => {
      const slept = Promise.withResolvers<undefined>();
      const sleeper = { atMs: nowMs + ms, wake: (): void => slept.resolve(undefined) };
      sleepers.add(sleeper);
      return {
        done: slept.promise,
        cancel: (): void => {
          sleepers.delete(sleeper);
        },
      };
    },
  };
  const fireNextSleep = async (): Promise<void> => {
    while (sleepers.size === 0) {
      await Bun.sleep(1);
    }
    const [next] = [...sleepers].sort((left, right) => left.atMs - right.atMs);
    if (next !== undefined) {
      sleepers.delete(next);
      nowMs = Math.max(nowMs, next.atMs);
      next.wake();
    }
  };
  return { clock, fireNextSleep, sleeping: (): number => sleepers.size };
}

export type { ManualClock, SeatEvidence, SeatState, WaitRig };
export { manualClock, runWaitAgainst, startWaitDaemon };
