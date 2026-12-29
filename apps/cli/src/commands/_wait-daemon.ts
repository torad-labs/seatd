import { createSeatdClient } from "@seatd/client/seatd-client";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import { FrameDecoder } from "@seatd/protocol/frame-codec";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import type { Output } from "../cli/cli-environment.types.ts";
import type { CommandContext } from "../cli/command-context.types.ts";
import { PLAIN_LOOKS } from "../style/_plain-look.ts";
import { hello } from "./_inspect-daemon.ts";
import type { ManualClock } from "./_wait-clock.ts";
import { type RefusalReply, refusalFrame, sendFrame } from "./_wait-wire.ts";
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

function helloReply(hasActivityStream: boolean): JsonValue {
  const capabilities = ["seat-status"];
  if (hasActivityStream) {
    capabilities.push("seat-activity-wait");
  }
  return hello(capabilities);
}

type SeatState = "working" | "waiting" | "idle" | "dead";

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
  /** How many status reads the daemon has received. */
  statusReads(): number;
  /** Holds each reply to a verb back by this long, as a slow daemon would. */
  setReplyDelay(verb: "hello" | "status" | "subscribe", delayMs: number): void;
  /** Parks every status reply from now until `releaseStatuses`, as a daemon that is answering late would. */
  holdStatuses(): void;
  /** Sends the parked status replies, each as the state of this moment. */
  releaseStatuses(): void;
  /** Answers `subscribe` with a refusal frame instead of opening a stream. */
  setSubscribeRefusal(refusal: RefusalReply | undefined): void;
  /** Answers `status` with a refusal frame instead of the seat's status. */
  setStatusRefusal(refusal: RefusalReply | undefined): void;
  pushEvent(event: string): void;
  setState(next: SeatState, reply?: string): void;
  /** The assessed state beside the legacy one, as a daemon with activity evidence sends it; undefined as an older one sends none. */
  setEvidence(next: SeatEvidence | undefined): void;
  stop(): void;
}

/** What the stand-in daemon is saying at the moment, and what it owes. */
interface Scene {
  readonly hasActivityStream: boolean;
  state: SeatState;
  evidence: SeatEvidence | undefined;
  reply: string;
  statusCount: number;
  subscriber: Bun.Socket<undefined> | undefined;
  readonly delays: { hello: number; status: number; subscribe: number };
  subscribeRefusal: RefusalReply | undefined;
  statusRefusal: RefusalReply | undefined;
  isHoldingStatuses: boolean;
  readonly parkedStatuses: Bun.Socket<undefined>[];
}

function sendStatus(scene: Scene, socket: Bun.Socket<undefined>): void {
  if (scene.statusRefusal !== undefined) {
    sendFrame(socket, refusalFrame(scene.statusRefusal));
    return;
  }
  const { state, evidence, reply } = scene;
  sendFrame(socket, { ok: true, result: statusFrame({ state, evidence, replyText: reply }) });
}

/** Sends now, or after the verb's delay; replies keep their request order because the delay is per verb. */
function replyAfter(delayMs: number, send: () => void): void {
  if (delayMs > 0) {
    setTimeout(send, delayMs);
  } else {
    send();
  }
}

function answerRequest(scene: Scene, socket: Bun.Socket<undefined>, request: JsonObject): void {
  if (typeof request.token === "string") {
    replyAfter(scene.delays.hello, () => sendFrame(socket, helloReply(scene.hasActivityStream)));
  } else if (request.verb === "subscribe") {
    replyAfter(scene.delays.subscribe, () => {
      if (scene.subscribeRefusal !== undefined) {
        sendFrame(socket, refusalFrame(scene.subscribeRefusal));
        return;
      }
      scene.subscriber = socket;
      sendFrame(socket, { ok: true, result: { subscribed: true, seat: "worker" } });
    });
  } else if (request.verb === "status") {
    scene.statusCount += 1;
    if (scene.isHoldingStatuses) {
      scene.parkedStatuses.push(socket);
    } else {
      replyAfter(scene.delays.status, () => sendStatus(scene, socket));
    }
  }
}

function startWaitDaemon(
  socketPath = `${Bun.env.TMPDIR ?? "/tmp"}/seatd-wait-${crypto.randomUUID().slice(0, SHORT_ID_LEN)}.sock`,
  hasActivityStream = false,
): WaitRig {
  const decoder = new FrameDecoder();
  const scene: Scene = {
    hasActivityStream,
    state: "working",
    evidence: undefined,
    reply: "",
    statusCount: 0,
    subscriber: undefined,
    delays: { hello: 0, status: 0, subscribe: 0 },
    subscribeRefusal: undefined,
    statusRefusal: undefined,
    isHoldingStatuses: false,
    parkedStatuses: [],
  };
  const listener = Bun.listen({
    unix: socketPath,
    socket: {
      binaryType: "uint8array",
      data(socket: Bun.Socket<undefined>, chunk: Uint8Array): void {
        for (const frame of decoder.push(chunk).frames) {
          if (frame.kind === "payload" && isJsonObjectValue(frame.payload)) {
            answerRequest(scene, socket, frame.payload);
          }
        }
      },
    },
  });
  return {
    socketPath,
    statusReads: () => scene.statusCount,
    setReplyDelay: (verb: "hello" | "status" | "subscribe", delayMs: number): void => {
      scene.delays[verb] = delayMs;
    },
    holdStatuses: (): void => {
      scene.isHoldingStatuses = true;
    },
    releaseStatuses: (): void => {
      scene.isHoldingStatuses = false;
      for (const socket of scene.parkedStatuses.splice(0)) {
        sendStatus(scene, socket);
      }
    },
    setSubscribeRefusal: (refusal: RefusalReply | undefined): void => {
      scene.subscribeRefusal = refusal;
    },
    setStatusRefusal: (refusal: RefusalReply | undefined): void => {
      scene.statusRefusal = refusal;
    },
    pushEvent: (event: string): void => {
      if (scene.subscriber !== undefined) {
        sendFrame(scene.subscriber, { type: "event", event, seat: "worker" });
      }
    },
    setState: (next: SeatState, nextReply = ""): void => {
      scene.state = next;
      scene.reply = nextReply;
    },
    setEvidence: (next: SeatEvidence | undefined): void => {
      scene.evidence = next;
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
    readonly isJson?: boolean;
  },
): Promise<{ readonly code: number; readonly out: string[]; readonly isClientOpen: boolean }> {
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
    report: {
      command: "wait",
      isJson: options.isJson ?? true,
      output,
      looks: PLAIN_LOOKS,
      subject: "worker",
    },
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
    return { code, out, isClientOpen: client.isOpen };
  } finally {
    client.close();
  }
}

const HANG_GUARD_MS = 2000;

/** The wait's result, or a failure naming the hang when nothing wakes it. */
async function settledWithin<Result>(pending: Promise<Result>): Promise<Result> {
  const hung = Bun.sleep(HANG_GUARD_MS).then((): never => {
    throw new Error("the wait never woke");
  });
  return await Promise.race([pending, hung]);
}

/** Until the wait has read the status and is asleep on the stream again. */
async function untilBlocked(rig: WaitRig, time: ManualClock, reads: number): Promise<void> {
  while (rig.statusReads() < reads || time.sleeping() === 0) {
    await Bun.sleep(1);
  }
}

/** Until the daemon has received a status read, for a wait that may hold no timer. */
async function untilRead(rig: WaitRig): Promise<void> {
  while (rig.statusReads() === 0) {
    await Bun.sleep(1);
  }
}

function matchedOf(out: readonly string[]): unknown {
  return JSON.parse(out[0] ?? "{}").result?.matched;
}

export type { SeatEvidence, SeatState, WaitRig };
export { HANG_GUARD_MS, matchedOf, runWaitAgainst, settledWithin, startWaitDaemon, untilBlocked, untilRead };
