import { withExtensionFields } from "@seatd/protocol/extension-fields";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { WireFailure } from "@seatd/protocol/protocol-result";
import type { VerbReply } from "@seatd/protocol/verb-reply.types";
import type { DeclareArguments, ResumeArguments, StartArguments } from "@seatd/protocol/verbs-lifecycle";
import type { NoArguments, SeatArguments } from "@seatd/protocol/verbs-seat-or-nothing";
import {
  invalidSeatNameFailure,
  launchRefusalOf,
  seatRunsDaemonFailure,
  seatUnknownFailure,
} from "@seatd/protocol/wire-refusals";
import { err, ok, type Result } from "#kernel/result.ts";
import { parseSeatGroup, type SeatGroup } from "#kernel/seat-group.ts";
import { launchedEpisodeField } from "#kernel/seat-id.ts";
import { newSeatNameRefusalReason, parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { handlerOf, type VerbContext, type VerbHandler } from "#kernel/verb-handler.ts";
import { parseWorkLabel, type WorkLabel } from "#kernel/work-label.ts";
import type { DeclarationsFailure, DeclarationsService } from "./declarations.service.ts";
import type { SeatStartOutcome } from "./seat-control.port.ts";

type DeclarationsContext = VerbContext<DeclarationsVerbPorts>;

/**
 * The reply of `start`, `resume` and `restart`: the `spawn` shape, plus whether the wake turn was
 * typed and the warnings the resume argv carried (§3.3).
 */
function startedReply(started: SeatStartOutcome): VerbReply {
  const base: JsonObject = {
    seat: started.seat,
    pid: started.pid,
    token: started.token,
    wakeSent: started.isWakeSent,
    warnings: [...started.warnings],
    ...launchedEpisodeField(started.episode),
  };
  return { kind: "reply", result: withExtensionFields(base, started.extensionFields) };
}

/** A field as sent, judged by its parser before anything is stored: refused as malformed when it is not one. */
function judgedOf<Value>(
  raw: string | undefined,
  parse: (raw: string) => Result<Value, string>,
): Result<Value | undefined, WireFailure> {
  if (raw === undefined) {
    return ok(undefined);
  }
  const judged = parse(raw);
  if (!judged.ok) {
    return err({ code: "MALFORMED", reason: judged.error });
  }
  return ok(judged.value);
}

/** What a declare or a start stores beside the seat's program: its group, and its work label set or cleared. */
interface DeclaredPlacement {
  readonly group: SeatGroup | undefined;
  readonly work: WorkLabel | undefined;
  readonly shouldClearWork: boolean | undefined;
}

/** A declare's or a start's group and work label, each judged before anything is stored or launched. */
function placementOf(args: DeclareArguments | StartArguments): Result<DeclaredPlacement, WireFailure> {
  const group = judgedOf(args.group, parseSeatGroup);
  if (!group.ok) {
    return group;
  }
  const work = judgedOf(args.work, parseWorkLabel);
  if (!work.ok) {
    return work;
  }
  return ok({ group: group.value, work: work.value, shouldClearWork: args.clearWork });
}

function runDeclare(context: DeclarationsContext, args: DeclareArguments): Promise<VerbReply> {
  const placement = placementOf(args);
  if (!placement.ok) {
    return Promise.resolve({ kind: "refused", failure: placement.error });
  }
  const declared = context.features.declarations.declare({
    seat: args.seat,
    provider: args.provider,
    workDir: args.workDir,
    model: args.model,
    effort: args.effort,
    extraArgs: args.extraArgs,
    ifAbsent: args.ifAbsent,
    env: args.env,
    harnessSessionId: args.harnessSessionId,
    endpoint: args.endpoint,
    ...placement.value,
  });
  if (!declared.ok) {
    return Promise.resolve({ kind: "refused", failure: declarationsFailureOf(declared.error) });
  }
  return Promise.resolve({
    kind: "reply",
    result: { seat: declared.value.seat, updated: declared.value.isUpdated },
  });
}

function runUndeclare(context: DeclarationsContext, args: SeatArguments): Promise<VerbReply> {
  const removed = context.features.declarations.undeclare(args.seat);
  if (!removed.ok) {
    return Promise.resolve({ kind: "refused", failure: declarationsFailureOf(removed.error) });
  }
  return Promise.resolve({
    kind: "reply",
    result: { seat: removed.value.seat, removed: removed.value.isRemoved },
  });
}

async function runStart(context: DeclarationsContext, args: StartArguments): Promise<VerbReply> {
  const placement = placementOf(args);
  if (!placement.ok) {
    return { kind: "refused", failure: placement.error };
  }
  const started = await context.features.declarations.start({
    seat: args.seat,
    provider: args.provider,
    workDir: args.workDir,
    model: args.model,
    effort: args.effort,
    extraArgs: args.extraArgs,
    env: args.env,
    resumeSessionId: args.resumeSessionId,
    connectionLost: context.connectionLost,
    ...placement.value,
  });
  if (!started.ok) {
    return { kind: "refused", failure: declarationsFailureOf(started.error) };
  }
  return startedReply(started.value);
}

/**
 * `stop` is a kill by another name: the same scope stop, the same `{killed}` shape. A seat with no
 * live process is not the same as a seat the daemon never heard of (§3.4 lists `stop` among the
 * verbs that name an unknown seat). A name the daemon still tracks or has a declaration for has
 * nothing to stop and answers `{killed: false}`, as `kill` does. Only a name it knows nowhere is
 * `UNKNOWN_SEAT`. The seat that runs this daemon is refused, as `kill` refuses it.
 *
 * A seat whose spawn is still in flight is waited for first, as long as that spawn takes, and then
 * killed: answering `killed: false` while it waits for admission would be followed by the seat
 * coming up. When that spawn fails, `killed: false` is the truth, and the name was known, since
 * something was spawning it. A start that waits for the seat before it to end, or for the host to count
 * what an earlier daemon left running, is not waited for: it is ended, and its caller told the seat was stopped. `kill` keeps the legacy answer, which never waits.
 */
async function runStop(context: DeclarationsContext, args: SeatArguments): Promise<VerbReply> {
  const { features } = context;
  const seat = parseSeatName(args.seat);
  if (!seat.ok) {
    return { kind: "refused", failure: invalidSeatNameFailure(args.seat) };
  }
  const isolated = features.seats.stopIsolated?.(seat.value);
  if (isolated !== undefined) {
    return { kind: "reply", result: { killed: await isolated } };
  }
  features.seats.stopLaunches(seat.value);
  const wasSpawning = await features.seats.awaitSpawns(seat.value);
  const stopped = await features.seats.kill(seat.value);
  if (stopped.ok) {
    return { kind: "reply", result: { killed: true } };
  }
  if (stopped.error.kind === "seatRunsDaemon") {
    return { kind: "refused", failure: seatRunsDaemonFailure(args.seat) };
  }
  if (wasSpawning || features.knownSeats.isKnown(seat.value)) {
    return { kind: "reply", result: { killed: false } };
  }
  return { kind: "refused", failure: seatUnknownFailure(args.seat) };
}

async function runResume(context: DeclarationsContext, args: ResumeArguments): Promise<VerbReply> {
  const resumed = await context.features.declarations.resume({
    seat: args.seat,
    sessionId: args.sessionId,
    connectionLost: context.connectionLost,
  });
  if (!resumed.ok) {
    return { kind: "refused", failure: declarationsFailureOf(resumed.error) };
  }
  return startedReply(resumed.value);
}

async function runRestart(context: DeclarationsContext, args: ResumeArguments): Promise<VerbReply> {
  const restarted = await context.features.declarations.restart({
    seat: args.seat,
    sessionId: args.sessionId,
  });
  if (!restarted.ok) {
    return { kind: "refused", failure: declarationsFailureOf(restarted.error) };
  }
  return startedReply(restarted.value);
}

/** A recovered row's warnings: only a row that warned carries the key, so every other is as earlier daemons sent it. */
function warningsField(warnings: readonly string[] | undefined): JsonObject {
  if (warnings === undefined) {
    return {};
  }
  return { warnings: [...warnings] };
}

async function runRecover(context: DeclarationsContext): Promise<VerbReply> {
  const outcome = await context.features.declarations.recover();
  return {
    kind: "reply",
    result: {
      recovered: outcome.recovered.map((row) => ({
        seat: row.seat,
        pid: row.pid,
        wakeSent: row.isWakeSent,
        ...warningsField(row.warnings),
      })),
      failed: outcome.failed.map((row) => ({ seat: row.seat, reason: row.reason })),
    },
  };
}

/**
 * A refused fleet lifecycle verb (docs/cli-reference.md §3.4). Bad declaration fields and a seat
 * with no declaration are `MALFORMED`; a seat the daemon does not know is `UNKNOWN_SEAT`; the
 * refusals a spawn can hit keep the codes `spawn` gives them, so a live seat, an untrusted
 * provider, a refused resume and a failed launch are `SPAWN_FAILED` and a closed daemon or a full
 * host is `BACKEND_DENIED`. Only the five existing wire codes appear.
 */
export function declarationsFailureOf(failure: DeclarationsFailure): WireFailure {
  switch (failure.kind) {
    case "malformed":
      return { code: "MALFORMED", reason: failure.reason };
    case "notDeclared":
      // §2.3: a start, resume or restart with no row and nothing supplied to make one.
      return { code: "MALFORMED", reason: "not declared and no --provider/--work-dir" };
    case "declarationExists":
      return { code: "DECLARATION_EXISTS", reason: `declaration already exists: ${failure.seat}` };
    case "unknownSeat":
    case "seatGone":
      return seatUnknownFailure(failure.seat);
    case "resumeRefused":
      // §3.3: a blank session id, or a provider that cannot resume, is a launch the daemon refuses.
      return { code: "SPAWN_FAILED", reason: failure.reason };
    case "nameRefused":
      // A declaration's name is one of its fields, and a field the daemon refuses is MALFORMED (§3.4).
      return { code: "MALFORMED", reason: newSeatNameRefusalReason(failure.refusal) };
    case "shuttingDown":
    case "alreadyLive":
    case "labelTaken":
    case "capacityExhausted":
    case "providerUntrusted":
    case "launchFailed":
    case "capAboveCeiling":
    case "capNotHeld":
      return launchRefusalOf(failure);
    default: {
      const unreachable: never = failure;
      throw new Error(`unreachable declarations failure ${JSON.stringify(unreachable)}`);
    }
  }
}

/**
 * The declarations block: the durable seat template and the lifecycle verbs that spawn from it
 * (docs/cli-reference.md §2, §3). `stop` is a kill, so the block asks the seats for it, waiting first on a
 * spawn in flight, and a seat the daemon knows of answers `killed: false` rather than unknown.
 */
export interface DeclarationsVerbPorts {
  readonly declarations: Pick<
    DeclarationsService,
    "declare" | "undeclare" | "start" | "resume" | "restart" | "recover"
  >;
  readonly seats: {
    stopIsolated?(seat: SeatName): Promise<boolean> | undefined;
    stopLaunches(seat: SeatName): void;
    awaitSpawns(seat: SeatName): Promise<boolean>;
    kill(seat: SeatName): Promise<Result<void, { readonly kind: "seatGone" | "seatRunsDaemon" }>>;
  };
  /** Whether the daemon tracks the seat or holds a declaration for it. */
  readonly knownSeats: { isKnown(seat: SeatName): boolean };
}

/** The declarations block's verbs, keyed by the protocol table's names. All but declare, undeclare and stop launch seats. */
export interface DeclarationsVerbs {
  readonly declare: VerbHandler<DeclareArguments, VerbReply>;
  readonly undeclare: VerbHandler<SeatArguments, VerbReply>;
  readonly start: VerbHandler<StartArguments, VerbReply>;
  readonly stop: VerbHandler<SeatArguments, VerbReply>;
  readonly resume: VerbHandler<ResumeArguments, VerbReply>;
  readonly restart: VerbHandler<ResumeArguments, VerbReply>;
  readonly recover: VerbHandler<NoArguments, VerbReply>;
}

export function declarationsVerbs(features: DeclarationsVerbPorts): DeclarationsVerbs {
  return {
    declare: handlerOf(features, { run: runDeclare }),
    undeclare: handlerOf(features, { run: runUndeclare }),
    start: handlerOf(features, { run: runStart, isSeatLaunch: true }),
    stop: handlerOf(features, { run: runStop }),
    resume: handlerOf(features, { run: runResume, isSeatLaunch: true }),
    restart: handlerOf(features, { run: runRestart, isSeatLaunch: true }),
    recover: handlerOf(features, { run: runRecover, isSeatLaunch: true }),
  };
}
