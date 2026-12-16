import { withExtensionFields } from "@seatd/protocol/extension-fields";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import type { KillEpisodeArguments } from "@seatd/protocol/verb-kill-episode";
import type { VerbReply } from "@seatd/protocol/verb-reply.types";
import type { KillArguments, SignalArguments, WriteArguments } from "@seatd/protocol/verbs-seat-input";
import type { NoArguments, SeatArguments } from "@seatd/protocol/verbs-seat-or-nothing";
import type { SpawnArguments } from "@seatd/protocol/verbs-spawn-labels";
import { invalidSeatNameFailure, seatUnknownFailure } from "@seatd/protocol/wire-refusals";
import { type AbsolutePath, parseAbsolutePath } from "#kernel/absolute-path.ts";
import type { EpisodeId } from "#kernel/episode-id.ts";
import { launchedEpisodeField, parseSeatId } from "#kernel/seat-id.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { handlerOf, type VerbContext, type VerbHandler } from "#kernel/verb-handler.ts";
import { connectionOwned } from "./connection-owned.policy.ts";
import type { SeatService } from "./seat.service.ts";
import type { SpawnRequest } from "./seat.types.ts";
import { runList, type SeatListPorts } from "./seat-list.handler.ts";
import { parsePlacement } from "./seat-placement.policy.ts";
import {
  initialGridOf,
  inputRefusedFailure,
  pipeSeatFailure,
  spawnFailureOf,
  unknownSignalFailure,
  workDirFailure,
  writeEncodingFailure,
} from "./seat-refusals.handler.ts";
import { isSeatSignal, signalNumberOf } from "./seat-signal.policy.ts";

type SeatContext = VerbContext<SeatVerbPorts>;

/** What `spawn` answers: the reply, carrying the episode it spawned so the connection can own it. */
type SpawnAnswer =
  | VerbReply
  | { readonly kind: "spawned"; readonly result: JsonValue; readonly episode: EpisodeId | undefined };

/**
 * Attribute a human attach write after checking for a known refusal and before queueing or sending it.
 * This records admission, not delivery: the mint identity and the decoded byte count, never the keystrokes
 * (`server/Dispatch.kt:718-736,755-771`; 08-repositories-and-storage.md, `attach_write`). Only an attach principal
 * is a human — host, gym, orchestrator and the seat itself journal nothing. A seat with no live labeled episode has
 * nothing to attribute against and is skipped. The journal call may throw: the write is then refused through the
 * connection's failure mapping and no bytes reach the seat.
 */
function attributeHumanWrite(
  context: SeatContext,
  write: { readonly seat: SeatName; readonly byteCount: number },
): void {
  const { features, principal } = context;
  if (principal.kind !== "attach") {
    return;
  }
  const live = features.seats.liveEpisode(write.seat);
  if (live === undefined) {
    return;
  }
  features.attribution.recordAttachWrite({
    seat: write.seat,
    episode: live.episode,
    principalMintId: principal.mintId,
    byteCount: write.byteCount,
  });
}

/**
 * One byte per UTF-16 code unit. A `Uint8Array` stores a number modulo 256, so a code unit above
 * 0xff keeps its low byte, which is how the legacy reads a latin1 body.
 */
function bytesOfCodeUnits(text: string): Uint8Array {
  const bytes = new Uint8Array(text.length);
  for (let index = 0; index < text.length; index += 1) {
    bytes[index] = text.charCodeAt(index);
  }
  return bytes;
}

function decodeWriteBytes(
  body: string,
  encoding: string | undefined,
): { readonly ok: true; readonly value: Uint8Array } | { readonly ok: false } {
  if (encoding === undefined) {
    return { ok: true, value: new TextEncoder().encode(body) };
  }
  if (encoding === "latin1") {
    return { ok: true, value: bytesOfCodeUnits(body) };
  }
  try {
    return { ok: true, value: bytesOfCodeUnits(atob(body)) };
  } catch (error) {
    if (error instanceof DOMException) {
      return { ok: false };
    }
    throw error;
  }
}

function runWrite(context: SeatContext, args: WriteArguments): Promise<VerbReply> {
  const { features } = context;
  const seat = parseSeatName(args.seat);
  if (!seat.ok) {
    return Promise.resolve({ kind: "refused", failure: invalidSeatNameFailure(args.seat) });
  }
  const decoded = decodeWriteBytes(args.bytes, args.encoding);
  if (!decoded.ok) {
    return Promise.resolve({ kind: "refused", failure: writeEncodingFailure() });
  }
  if (features.seats.isPipeSeat(seat.value)) {
    return Promise.resolve({ kind: "refused", failure: pipeSeatFailure(seat.value) });
  }
  const written = features.seats.write(seat.value, decoded.value, {
    beforeTyping: (): void => {
      attributeHumanWrite(context, { seat: seat.value, byteCount: decoded.value.byteLength });
    },
  });
  if (!written.ok) {
    if (written.error.kind === "inputRefused") {
      return Promise.resolve({
        kind: "refused",
        failure: inputRefusedFailure(seat.value, written.error.reason),
      });
    }
    return Promise.resolve({
      kind: "refused",
      failure: seatUnknownFailure(args.seat),
    });
  }
  return Promise.resolve({ kind: "reply", result: {} });
}

async function runSpawn(context: SeatContext, args: SpawnArguments): Promise<SpawnAnswer> {
  const { features, principal } = context;
  const seat = parseSeatName(args.seat);
  if (!seat.ok) {
    return { kind: "refused", failure: invalidSeatNameFailure(args.seat) };
  }
  let workDir: AbsolutePath | undefined;
  if (args.workDir !== ".") {
    const absolute = parseAbsolutePath(args.workDir);
    if (!absolute.ok) {
      return { kind: "refused", failure: workDirFailure() };
    }
    workDir = absolute.value;
  }
  let outputLog: AbsolutePath | undefined;
  if (args.outputLog !== undefined) {
    const absolute = parseAbsolutePath(args.outputLog);
    if (!absolute.ok) {
      return { kind: "refused", failure: { code: "MALFORMED", reason: "An output log must be absolute." } };
    }
    outputLog = absolute.value;
  }
  const size = initialGridOf(args.initialGrid);
  if (!size.ok) {
    return { kind: "refused", failure: size.error };
  }
  const placement = parsePlacement(args);
  if (!placement.ok) {
    return { kind: "refused", failure: { code: "MALFORMED", reason: placement.error } };
  }
  const request: SpawnRequest = {
    seat: seat.value,
    provider: args.provider,
    workDir,
    episodeLabel: args.episodeLabel,
    extraArgs: args.extraArgs,
    env: args.env,
    model: args.model,
    labels: args.labels,
    requester: principal,
    shouldRemainOnExit: args.shouldRemainOnExit,
    unsetEnv: args.unsetEnv,
    outputLog,
    outputLogMaxBytes: args.outputLogMaxBytes,
    size: size.value,
    ...placement.value,
  };
  const spawned = await features.seats.spawn(request);
  if (!spawned.ok) {
    return { kind: "refused", failure: spawnFailureOf(spawned.error) };
  }
  const result = withExtensionFields(
    {
      seat: spawned.value.seat,
      pid: spawned.value.pid,
      token: spawned.value.token,
      ...launchedEpisodeField(spawned.value.episode),
    },
    spawned.value.extensionFields,
  );
  return { kind: "spawned", result, episode: connectionOwned(args, spawned.value.episode) };
}

function runSignal(context: SeatContext, args: SignalArguments): Promise<VerbReply> {
  const { features } = context;
  const seat = parseSeatName(args.seat);
  if (!seat.ok) {
    return Promise.resolve({ kind: "refused", failure: invalidSeatNameFailure(args.seat) });
  }
  if (!isSeatSignal(args.sig)) {
    return Promise.resolve({ kind: "refused", failure: unknownSignalFailure(args.sig) });
  }
  const signaled = features.seats.signal(seat.value, args.sig);
  if (!signaled.ok) {
    return Promise.resolve({ kind: "refused", failure: seatUnknownFailure(args.seat) });
  }
  return Promise.resolve({ kind: "reply", result: {} });
}

/**
 * With an `episodeLabel`, the seat is killed only if its current generation was spawned under it, and
 * a seat that is not that one answers `{killed: false}` as a seat gone does (19-contracts.md section
 * 3.2). `stop` never carries one.
 */
async function runKill(context: SeatContext, args: KillArguments): Promise<VerbReply> {
  const { features } = context;
  const seat = parseSeatName(args.seat);
  if (!seat.ok) {
    return { kind: "refused", failure: invalidSeatNameFailure(args.seat) };
  }
  const killed = await features.seats.kill(seat.value, args.episodeLabel);
  if (!killed.ok) {
    return { kind: "reply", result: { killed: false } };
  }
  // The seat's own kill already closed its credentials; the invalidation reaches the bound
  // connections as a delivery through `watchRevoked`, never as a second read here.
  return { kind: "reply", result: { killed: true } };
}

/**
 * `killed` says the Stop was delivered. `observedExit` is added only to a positive one, and only when the episode's own
 * process was seen to end by then: it states what was seen, as a roster row does, never that this Stop ended the
 * process. A signal that has no number in the roster's table is not stated, so no peer reads a signal that never was.
 */
async function runKillEpisode(context: SeatContext, args: KillEpisodeArguments): Promise<VerbReply> {
  const episode = parseSeatId(args.episodeId);
  if (episode === undefined) {
    return { kind: "reply", result: { killed: false } };
  }
  const { isStopped, exit } = await context.features.seats.killEpisode(episode);
  if (!isStopped || exit === undefined) {
    return { kind: "reply", result: { killed: isStopped } };
  }
  const signal = signalNumberOf(exit.signal);
  let observedExit: JsonObject = {};
  if (exit.code !== undefined) {
    observedExit = { ...observedExit, exitCode: exit.code };
  }
  if (signal !== 0) {
    observedExit = { ...observedExit, signal };
  }
  if (Object.keys(observedExit).length === 0) {
    return { kind: "reply", result: { killed: true } };
  }
  return { kind: "reply", result: { killed: true, observedExit } };
}

function runAlive(context: SeatContext, args: SeatArguments): Promise<VerbReply> {
  const { features } = context;
  const seat = parseSeatName(args.seat);
  if (!seat.ok) {
    return Promise.resolve({ kind: "refused", failure: invalidSeatNameFailure(args.seat) });
  }
  return Promise.resolve({ kind: "reply", result: { alive: features.seats.isAlive(seat.value) } });
}

/**
 * The seats block: a seat's process, made, written to, signaled, killed, listed and probed. It needs the
 * seat service, the activity status reads for `list`, and the attribution that journals a human attach
 * write before its bytes reach the seat.
 */
interface SeatVerbPorts extends SeatListPorts {
  readonly seats: Pick<
    SeatService,
    "spawn" | "write" | "signal" | "kill" | "killEpisode" | "list" | "isAlive" | "liveEpisode" | "isPipeSeat"
  >;
  readonly attribution: {
    recordAttachWrite(request: {
      readonly seat: SeatName;
      readonly episode: EpisodeId;
      readonly principalMintId: string;
      readonly byteCount: number;
    }): void;
  };
}

/** The seats block's verbs, keyed by the protocol table's names. `spawn` launches a seat. */
interface SeatVerbs {
  readonly spawn: VerbHandler<SpawnArguments, SpawnAnswer>;
  readonly write: VerbHandler<WriteArguments, VerbReply>;
  readonly signal: VerbHandler<SignalArguments, VerbReply>;
  readonly kill: VerbHandler<KillArguments, VerbReply>;
  readonly killEpisode: VerbHandler<KillEpisodeArguments, VerbReply>;
  readonly list: VerbHandler<NoArguments, VerbReply>;
  readonly alive: VerbHandler<SeatArguments, VerbReply>;
}

function seatVerbs(features: SeatVerbPorts): SeatVerbs {
  return {
    spawn: handlerOf(features, { run: runSpawn, isSeatLaunch: true }),
    write: handlerOf(features, { run: runWrite }),
    signal: handlerOf(features, { run: runSignal }),
    kill: handlerOf(features, { run: runKill }),
    killEpisode: handlerOf(features, { run: runKillEpisode }),
    list: handlerOf(features, { run: runList }),
    alive: handlerOf(features, { run: runAlive }),
  };
}

export type { SeatVerbPorts, SeatVerbs };
export { seatVerbs };
