import { createSeatdClient, type SeatdClient } from "@seatd/client/seatd-client";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import { FLEET_CAPABILITY } from "@seatd/protocol/fleet";
import { encodeFrame, FrameDecoder } from "@seatd/protocol/frame-codec";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import { pathInRoot, ROOT_FILE } from "@seatd/protocol/root-folder";
import { PIPE_CONTROL_CAPABILITY } from "@seatd/protocol/verb-pipe-control";
import { CHILD_SEATS_CHANGED_CAPABILITY } from "@seatd/protocol/verb-pipe-input";
import { PIPE_MODEL_SWITCHES_CAPABILITY } from "@seatd/protocol/verb-pipe-model-switches";
import {
  PIPE_PEER_SOCKET_CAPABILITY,
  PIPE_SWAP_REPORTS_CAPABILITY,
  type PipeReportEvent,
  parsePipeReport,
} from "@seatd/protocol/verb-pipe-seat";
import { PIPE_SEAT_RENAME_CAPABILITY } from "@seatd/protocol/verb-seat-rename";

/*
 * A stand-in seatd for `seatd-pipe`'s tests: a few lines that speak protocol 1 on a real unix socket and answer
 * `list`, `pipeSpawn`, `pipeReport`, `identify` and `pipeInput` as each scenario scripts them. It can go away, closing every
 * connection, and come back as a new daemon with a script of its own, as a restart of seatd does.
 */

const HOST_TOKEN_DIGITS = 64;
const HOST_TOKEN = "a".repeat(HOST_TOKEN_DIGITS);
/** The hello: a daemon scripted with lines for the program says it sends them. */
function helloOf(script: Script): JsonValue {
  const capabilities = ["pipe-seats", "token-identify"];
  if (script.routes !== undefined) {
    capabilities.push(PIPE_MODEL_SWITCHES_CAPABILITY);
  }
  if (script.pipeInput !== undefined) {
    capabilities.push("pipe-input");
  }
  if (script.hasSwapReports !== false) {
    capabilities.push(PIPE_SWAP_REPORTS_CAPABILITY);
  }
  if (script.hasPeerSocket !== false) {
    capabilities.push(PIPE_PEER_SOCKET_CAPABILITY);
  }
  if (script.fleetMeter !== undefined) {
    capabilities.push(FLEET_CAPABILITY);
  }
  if (script.hasPipeControl === true) {
    capabilities.push(PIPE_CONTROL_CAPABILITY);
  }
  if (script.hasPipeSeatRename === true) {
    capabilities.push(PIPE_SEAT_RENAME_CAPABILITY);
  }
  if (script.hasChildSeatNews === true) {
    capabilities.push(CHILD_SEATS_CHANGED_CAPABILITY);
  }
  return {
    ok: true,
    result: { authenticated: true, protocolVersion: 1, capabilities, writeEnc: ["latin1"] },
  };
}
/** The verbs whose unanswered request the stand-in remembers, for `offer` to answer later. */
const HELD_VERBS: readonly string[] = ["pipeInput", "fleetMeter", "pipeSpawn", "identify"];
const ACCEPTED: JsonValue = { ok: true, result: {} };
const NO_SEATS: JsonValue = { ok: true, result: { seats: [] } };

/** What a daemon that no longer holds the seat answers when asked who holds its token. */
const UNKNOWN_TOKEN: JsonValue = {
  ok: false,
  error: "UNKNOWN_SEAT",
  reason: "no live seat holds that token",
};

/** One request the stand-in daemon was sent: its verb, its arguments, and which connection, by the order they opened. */
interface Request {
  readonly verb: string;
  readonly args: JsonObject;
  readonly connection: number;
}

/** How one daemon answers: `pipeSpawn` and `identify` as the scenario says, the rest as a daemon up and empty does. */
interface Script {
  /** The plan, one by what was asked, or `never` to leave the request unanswered, as a daemon stuck under load does. */
  readonly pipeSpawn: JsonValue | "never" | ((asked: JsonObject) => JsonValue);
  /** The model routes it answers with, as the test changes them, or `never` to leave the request unanswered. */
  readonly routes?: { current: JsonObject[] | "never" };
  /** Who holds the token, nobody unless given, or `never` to leave the request unanswered. */
  readonly identify?: JsonValue | "never";
  /** Advertise fleet and answer its meter, or hold it like a stalled daemon. */
  readonly fleetMeter?: JsonValue | "never";
  readonly hasSwapReports?: boolean;
  readonly shouldHoldReports?: boolean;
  /** False for a daemon from before the peer-socket route rule, which a current launcher must not tell a bridge of. */
  readonly hasPeerSocket?: boolean;
  /** True for a daemon that hands control commands over on `pipeInput`. */
  readonly hasPipeControl?: boolean;
  /** True for a daemon that handles held-seat `pipeSpawn` adopt (`pipes.again`) without launching. */
  readonly hasPipeSeatRename?: boolean;
  /** True for a daemon that tells a launcher's held ask when a seat its program started changes. */
  readonly hasChildSeatNews?: boolean;
  /** The rows `list` answers with, as the test changes them; absent, the daemon lists no seats. */
  readonly seats?: { rows: readonly JsonObject[] };
  /**
   * The answers to `pipeInput`, one per ask, oldest first; once they run out an ask is held unanswered, as a daemon
   * with no line holds it. Absent, the daemon sends no lines.
   */
  readonly pipeInput?: JsonValue[];
}

/** A daemon on the root's socket, one generation after another, each with its own script. */
interface StandIn {
  readonly root: string;
  /** The arguments of each request of one verb, oldest first. */
  sent(verb: string): readonly JsonObject[];
  /** Each request of one verb with the connection it came on, oldest first. */
  requests(verb: string): readonly Request[];
  /** What each `pipeReport` said became of the program, as the daemon reads it. */
  reports(): readonly PipeReportEvent[];
  /**
   * Answer the oldest held request (a `pipeSpawn` it left unanswered too), or queue a line for the next pipeInput.
   * With `verb`, the oldest held request of that verb, whatever else is held.
   */
  offer(answer: JsonValue, verb?: string): void;
  /** True while at least one held request (such as `pipeInput`) remains open on the socket. */
  hasHeldAsk(): boolean;
  /** The daemon goes away, closing every connection, and a new one with `script` answers in its place. */
  restart(script: Script): void;
  end(): void;
}

interface StandInState {
  readonly requests: Request[];
  readonly connections: WeakMap<Bun.Socket<FrameDecoder>, number>;
  lastConnection: number;
  script: Script;
  /** The held requests, oldest first: the connection each came on and its verb. */
  readonly heldAsks: { readonly socket: Bun.Socket<FrameDecoder>; readonly verb: string }[];
}

function answerTo(request: Request, script: Script): JsonValue | "never" {
  switch (request.verb) {
    case "pipeReport":
      if (script.shouldHoldReports === true) {
        return "never";
      }
      return ACCEPTED;
    case "fleetMeter":
      return script.fleetMeter ?? UNKNOWN_TOKEN;
    case "list":
      if (script.seats === undefined) {
        return NO_SEATS;
      }
      return { ok: true, result: { seats: [...script.seats.rows] } };
    case "pipeModelSwitches":
      if (script.routes?.current === "never") {
        return "never";
      }
      return { ok: true, result: { modelSwitches: script.routes?.current ?? [] } };
    case "pipeSpawn":
      if (typeof script.pipeSpawn === "function") {
        return script.pipeSpawn(request.args);
      }
      return script.pipeSpawn;
    case "identify":
      return script.identify ?? UNKNOWN_TOKEN;
    case "pipeInput":
      return script.pipeInput?.shift() ?? "never";
    default:
      return ACCEPTED;
  }
}

/** The hello a client opens with carries its token and names no verb. */
function answerOf(
  payload: JsonValue,
  state: StandInState,
  socket: Bun.Socket<FrameDecoder>,
): JsonValue | "never" {
  if (!isJsonObjectValue(payload)) {
    return "never";
  }
  if (typeof payload.token === "string" && payload.verb === undefined) {
    return helloOf(state.script);
  }
  if (typeof payload.verb !== "string") {
    return "never";
  }
  const { args: given } = payload;
  let args: JsonObject = {};
  if (isJsonObjectValue(given)) {
    args = given;
  }
  const request = { verb: payload.verb, args, connection: state.connections.get(socket) ?? 0 };
  state.requests.push(request);
  const answer = answerTo(request, state.script);
  if (answer === "never" && HELD_VERBS.includes(request.verb)) {
    state.heldAsks.push({ socket, verb: request.verb });
  }
  return answer;
}

function reply(socket: Bun.Socket<FrameDecoder>, answer: JsonValue | "never"): void {
  if (answer === "never") {
    return;
  }
  const encoded = encodeFrame(answer);
  if (encoded.ok) {
    socket.write(encoded.value);
  }
}

function listen(root: string, state: StandInState): Bun.UnixSocketListener<FrameDecoder> {
  return Bun.listen<FrameDecoder>({
    unix: `${root}/seatd.sock`,
    socket: {
      binaryType: "uint8array",
      open(socket: Bun.Socket<FrameDecoder>): void {
        socket.data = new FrameDecoder();
        state.lastConnection += 1;
        state.connections.set(socket, state.lastConnection);
      },
      data(socket: Bun.Socket<FrameDecoder>, chunk: Uint8Array): void {
        for (const frame of socket.data.push(chunk).frames) {
          if (frame.kind === "payload") {
            reply(socket, answerOf(frame.payload, state, socket));
          }
        }
      },
      close(socket: Bun.Socket<FrameDecoder>): void {
        for (const held of state.heldAsks.filter((each) => each.socket === socket)) {
          state.heldAsks.splice(state.heldAsks.indexOf(held), 1);
        }
      },
    },
  });
}

function reportsIn(requests: readonly Request[]): readonly PipeReportEvent[] {
  return requests
    .filter((request) => request.verb === "pipeReport")
    .map((request) => {
      const parsed = parsePipeReport(request.args);
      if (!parsed.ok) {
        throw new Error(`a report the daemon cannot read: ${JSON.stringify(request.args)}`);
      }
      return parsed.value.event;
    });
}

/** A root folder of its own, with a host token in it, and a daemon on its socket answering by `script`. */
async function standIn(script: Script): Promise<StandIn> {
  const made = Bun.spawnSync(["mktemp", "-d", "/tmp/seatd-pipe-run.XXXXXX"]);
  if (made.exitCode !== 0) {
    throw new Error(made.stderr.toString());
  }
  const root = made.stdout.toString().trim();
  await Bun.write(`${root}/host.token`, HOST_TOKEN);
  const requests: Request[] = [];
  const state: StandInState = {
    requests,
    connections: new WeakMap(),
    lastConnection: 0,
    script,
    heldAsks: [],
  };
  let server = listen(root, state);
  return {
    root,
    sent: (verb: string): readonly JsonObject[] =>
      requests.filter((request) => request.verb === verb).map((request) => request.args),
    requests: (verb: string): readonly Request[] => requests.filter((request) => request.verb === verb),
    reports: (): readonly PipeReportEvent[] => reportsIn(requests),
    offer: (answer: JsonValue, verb?: string): void => {
      const at = state.heldAsks.findIndex((each) => verb === undefined || each.verb === verb);
      if (at === -1) {
        state.script.pipeInput?.push(answer);
        return;
      }
      for (const held of state.heldAsks.splice(at, 1)) {
        reply(held.socket, answer);
      }
    },
    hasHeldAsk: (): boolean => state.heldAsks.length > 0,
    restart: (next: Script): void => {
      server.stop(true);
      state.heldAsks.splice(0);
      state.script = next;
      server = listen(root, state);
    },
    end: (): void => {
      server.stop(true);
      Bun.spawnSync(["rm", "-rf", "--", root]);
    },
  };
}

async function connectToStandIn(root: string | undefined): Promise<Result<SeatdClient, string>> {
  if (root === undefined) {
    return err("the pipe test did not name its daemon root");
  }
  const connected = await createSeatdClient({
    socketPath: pathInRoot(root, ROOT_FILE.socket),
    token: HOST_TOKEN,
  });
  if (connected.ok) {
    return ok(connected.value);
  }
  return err(connected.error.reason);
}

export type { Script, StandIn };
export { connectToStandIn, HOST_TOKEN, standIn, UNKNOWN_TOKEN };
