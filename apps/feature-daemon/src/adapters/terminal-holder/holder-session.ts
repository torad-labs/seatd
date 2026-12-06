import { encodeHello } from "@seatd/holder-protocol/holder-encoders";
import { createHolderFrameDecoder } from "@seatd/holder-protocol/holder-frames";
import type { HolderExit, HolderMessage, WelcomeFields } from "@seatd/holder-protocol/holder-messages.types";
import { HOLDER_CAPABILITIES, HOLDER_PROTOCOL_VERSION } from "@seatd/holder-protocol/holder-protocol";
import { readHolderFrame } from "@seatd/holder-protocol/holder-readers";
import type { SeatExit } from "#features/seats/seat.types.ts";
import type {
  HeldTerminal,
  HolderConnection,
  HolderEvents,
  HolderRefusal,
} from "#features/seats/terminal-holder.port.ts";
import type { Clock } from "#kernel/clock.port.ts";
import type { Logger } from "#kernel/logger.port.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import { connectionOf } from "./holder-connection.ts";
import {
  answerStop,
  createSession,
  end,
  exitOf,
  flush,
  type Handing,
  type Session,
  type SpawnAnswer,
  send,
  sizeOf,
} from "./holder-session-state.ts";

/*
 * One controller connection to the terminal holder over `holder.sock` (20-terminal-holder.md section 4):
 * `hello` with the token, then the holder's `welcome`, each held terminal with its replay, and `heldEnd`.
 * From there the connection carries spawns and their answers, the terminals' bytes both ways and their
 * exits, until a `detach`, a `superseded`, or the socket closing ends it.
 */

function welcomed(session: Session, welcome: WelcomeFields): void {
  if (welcome.protocol !== HOLDER_PROTOCOL_VERSION) {
    session.answer.resolve(
      err({ kind: "refused", reason: `the terminal holder speaks protocol ${welcome.protocol}, not 1` }),
    );
    end(session, "the terminal holder speaks another protocol");
    return;
  }
  session.logger.info("the terminal holder welcomed this daemon", {
    holderPid: welcome.holder.pid,
    instance: welcome.holder.instance,
    startedAt: new Date(welcome.holder.startedAt).toISOString(),
    protocol: welcome.protocol,
    capabilities: welcome.capabilities,
    replayBytes: welcome.replayBytes,
  });
  session.phase = { kind: "handing", welcome, held: [] };
}

/** How a terminal that ended while no controller listened ended, if it did. */
function heldExitOf(exit: HolderExit | undefined): SeatExit | undefined {
  if (exit === undefined) {
    return undefined;
  }
  return exitOf(exit);
}

function heldOf(handing: Handing): HeldTerminal {
  const { fields } = handing;
  return {
    id: fields.id,
    pid: fields.pid,
    size: sizeOf(fields),
    tag: fields.tag,
    spawnedAt: fields.spawnedAt,
    offset: fields.offset,
    exit: heldExitOf(fields.exit),
    replay: { size: sizeOf(fields.replay), steps: handing.steps, isTruncated: fields.replay.isTruncated },
  };
}

/** The frames of the hand-over: each terminal, its replay, and `heldEnd`, which answers the connect. */
function readHanding(session: Session, message: HolderMessage): void {
  const { phase } = session;
  if (phase.kind !== "handing") {
    return;
  }
  switch (message.kind) {
    case "terminal":
      session.handing.set(message.id, { fields: message, steps: [] });
      return;
    case "replayData":
      session.handing.get(message.id)?.steps.push({ kind: "output", bytes: message.bytes });
      return;
    case "replayResize":
      session.handing.get(message.id)?.steps.push({ kind: "resize", size: sizeOf(message) });
      return;
    case "replayEnd": {
      const handing = session.handing.get(message.id);
      session.handing.delete(message.id);
      if (handing !== undefined) {
        phase.held.push(heldOf(handing));
      }
      return;
    }
    case "heldEnd":
      session.phase = { kind: "live" };
      session.answer.resolve(ok(connectionOf(session, { welcome: phase.welcome, held: phase.held })));
      return;
    default:
      readLive(session, message);
  }
}

function answerSpawn(session: Session, request: number, answer: SpawnAnswer): void {
  const waiting = session.spawns.get(request);
  session.spawns.delete(request);
  waiting?.(answer);
}

/** The live exchange, after `heldEnd`. */
function readLive(session: Session, message: HolderMessage): void {
  const { events } = session;
  switch (message.kind) {
    case "data":
      session.waits?.invalidate(message.id);
      events.output(message.id, message.bytes);
      return;
    case "exited":
      session.waits?.invalidate(message.id);
      events.exited(message.id, exitOf(message));
      return;
    case "stopAnswered":
      answerStop(session, message);
      return;
    case "spawned":
      answerSpawn(session, message.request, ok({ id: message.id, pid: message.pid }));
      return;
    case "spawnFailed":
      answerSpawn(session, message.request, err({ reason: message.reason }));
      return;
    case "stopping":
      session.waits?.close();
      events.stopping(message.deadlineMs);
      return;
    case "waitObserved":
      session.waits?.receive(message);
      return;
    default:
      session.logger.warn("the terminal holder sent a frame out of its place", { frameKind: message.kind });
  }
}

function readMessage(session: Session, message: HolderMessage): void {
  switch (message.kind) {
    case "welcome":
      welcomed(session, message);
      return;
    case "refused":
      session.answer.resolve(err({ kind: "refused", reason: message.reason }));
      end(session, message.reason);
      return;
    case "superseded":
      session.isDetached = true;
      session.events.disconnected({ kind: "superseded" });
      end(session, "another controller took the terminal holder");
      return;
    default:
      if (session.phase.kind === "handing") {
        readHanding(session, message);
      } else if (session.phase.kind === "live") {
        readLive(session, message);
      }
  }
}

function receive(session: Session, chunk: Uint8Array): void {
  const pushed = session.decoder.push(chunk);
  for (const frame of pushed.frames) {
    if (session.phase.kind === "ended") {
      return;
    }
    const read = readHolderFrame(frame);
    if (!read.ok) {
      session.logger.warn("a frame from the terminal holder does not read", {
        frameKind: read.error.frameKind,
        reason: read.error.reason,
      });
    } else if (read.value !== undefined) {
      try {
        readMessage(session, read.value);
      } catch (error) {
        session.logger.error("handling a frame from the terminal holder threw; isolating frame", {
          frameKind: read.value.kind,
          error,
        });
      }
    }
  }
  if (pushed.failure !== undefined) {
    end(session, `the terminal holder's stream broke: ${pushed.failure.kind}`);
  }
}

interface SessionOptions {
  readonly socketPath: string;
  readonly token: string;
  readonly events: HolderEvents;
  readonly logger: Logger;
  readonly clock: Clock;
  /** The caller's monotonic deadline, shared by every startup attempt. */
  readonly deadline: number;
}

/** A completed or refused greeting always cancels its deadline, including when the peer closes. */
async function greet(
  session: Session,
  options: SessionOptions,
): Promise<Result<HolderConnection, HolderRefusal>> {
  if (session.phase.kind === "ended") {
    return session.answer.promise;
  }
  const expire = (): void => {
    if (session.phase.kind !== "live") {
      end(session, "the terminal holder did not finish its handover before the connection deadline");
    }
  };
  const remaining = options.deadline - options.clock.monotonicMs();
  const timer = options.clock.setTimer(Math.max(0, remaining), expire);
  try {
    if (remaining <= 0) {
      expire();
    } else {
      send(
        session,
        encodeHello({
          protocol: HOLDER_PROTOCOL_VERSION,
          token: options.token,
          capabilities: HOLDER_CAPABILITIES,
        }),
      );
    }
    return await session.answer.promise;
  } finally {
    options.clock.clearTimer(timer);
  }
}

/** Says hello on an open socket, and answers once the holder has handed every terminal over or refused. */
export async function openSession(options: SessionOptions): Promise<Result<HolderConnection, HolderRefusal>> {
  const answer = Promise.withResolvers<Result<HolderConnection, HolderRefusal>>();
  const earlyChunks: Uint8Array[] = [];
  let earlyEndReason: string | undefined;
  let session: Session | undefined;
  let socket: Bun.Socket<undefined>;
  try {
    socket = await Bun.connect({
      unix: options.socketPath,
      socket: {
        data: (_socket: Bun.Socket<undefined>, chunk: Uint8Array): void => {
          if (session === undefined) {
            earlyChunks.push(Uint8Array.from(chunk));
          } else {
            receive(session, chunk);
          }
        },
        drain: (): void => {
          if (session !== undefined) {
            flush(session);
          }
        },
        close: (): void => {
          if (session === undefined) {
            earlyEndReason ??= "the terminal holder closed the connection";
          } else {
            end(session, "the terminal holder closed the connection");
          }
        },
        error: (_socket: Bun.Socket<undefined>, error: Error): void => {
          const reason = `the connection to the terminal holder failed: ${error.message}`;
          if (session === undefined) {
            earlyEndReason ??= reason;
          } else {
            end(session, reason);
          }
        },
      },
    });
  } catch (error) {
    return err({ kind: "unreachable", reason: `nothing answers at ${options.socketPath}: ${String(error)}` });
  }
  session = createSession({
    logger: options.logger,
    clock: options.clock,
    events: options.events,
    socket,
    decoder: createHolderFrameDecoder(),
    answer,
  });
  for (const chunk of earlyChunks.splice(0)) {
    if (session.phase.kind !== "ended") {
      receive(session, chunk);
    }
  }
  if (earlyEndReason !== undefined) {
    end(session, earlyEndReason);
  }
  return greet(session, options);
}
