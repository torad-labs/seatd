import { changedScopeFields } from "@seatd/protocol/changed-scope";
import { isolationFields } from "@seatd/protocol/isolation-summary";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { WireFailure } from "@seatd/protocol/protocol-result";
import { writeSeatClassificationFields } from "@seatd/protocol/seat-classification";
import { writeSeatLaunchSection } from "@seatd/protocol/seat-launch";
import { type StatusPressure, statusPressureFields } from "@seatd/protocol/status-pressure";
import type { VerbReply } from "@seatd/protocol/verb-reply.types";
import type { SeatArguments } from "@seatd/protocol/verbs-seat-or-nothing";
import { invalidSeatNameFailure, renderScreenHash, seatUnknownFailure } from "@seatd/protocol/wire-refusals";
import { keepTail } from "#kernel/json-string-bytes.ts";
import { parseSeatName } from "#kernel/seat-name.ts";
import { handlerOf, type VerbContext, type VerbHandler } from "#kernel/verb-handler.ts";
import type { StatusService } from "./status.service.ts";
import type {
  StatusEpisodeSnapshot,
  StatusFailure,
  StatusPressureSnapshot,
  StatusResult,
  StatusScreenSnapshot,
  StoredDeclaration,
} from "./status.types.ts";
import { reportedStateOf } from "./status-activity.policy.ts";

type StatusContext = VerbContext<StatusVerbPorts>;

/** The most `status` answers of the newest assistant text, its end kept, 64 KiB. */
const MAX_LAST_ASSISTANT_BYTES = 65_536;

/** Leads a `lastAssistant.text` whose beginning was cut to fit `MAX_LAST_ASSISTANT_BYTES`. */
const LAST_ASSISTANT_CUT_MARKER = "[earlier text cut] ";

function screenSectionOf(screen: StatusScreenSnapshot | undefined): JsonObject | null {
  if (screen === undefined) {
    return null;
  }
  if (screen.isIncomplete) {
    return { hash: renderScreenHash(screen.hash), isIncomplete: true };
  }
  return { hash: renderScreenHash(screen.hash) };
}

function episodeSectionOf(episode: StatusEpisodeSnapshot | undefined): JsonObject | null {
  if (episode === undefined) {
    return null;
  }
  return { label: episode.label ?? null, startedAt: episode.startedAt };
}

function declarationSectionOf(declaration: StoredDeclaration | undefined): JsonObject | null {
  if (declaration === undefined) {
    return null;
  }
  return {
    provider: declaration.provider,
    workDir: declaration.workDir,
    model: declaration.model ?? null,
    effort: declaration.effort,
  };
}

/** The run's pressure as the wire carries it: only what is set, and nothing at all for a quiet seat. */
function pressureOf(pressure: StatusPressureSnapshot | undefined): StatusPressure | undefined {
  if (pressure === undefined) {
    return undefined;
  }
  return {
    ...(pressure.inputBlocked !== undefined && { inputBlocked: pressure.inputBlocked }),
    inputRefused: [...pressure.inputRefused].map(([reason, count]) => ({ reason, count })),
    outputGaps: pressure.outputGaps,
  };
}

function activitySectionOf(activity: NonNullable<StatusResult["activity"]>): JsonObject {
  return {
    // Protocol 1 clients know only the original four states; evidence carries an unknown assessment.
    state: reportedStateOf(activity.state),
    source: activity.source,
    observedAt: activity.observedAt,
    lastOutputAt: activity.lastOutputAt ?? null,
    ...(activity.silenceMs !== undefined && { silenceMs: activity.silenceMs }),
    evidence: {
      state: activity.evidence.state,
      reason: activity.evidence.reason,
      coverage: activity.evidence.coverage,
      sampledAt: activity.evidence.sampledAt,
      processCount: activity.evidence.processCount,
      cpuDeltaTicks: activity.evidence.cpuDeltaTicks ?? null,
      terminalInputCount: activity.evidence.terminalInputCount,
      uncertainties: [...activity.evidence.uncertainties],
    },
  };
}

/**
 * One status object, every section beside the source that produced it. An absent section is
 * `null` and its source says `none`. The declaration section names provider, working directory,
 * model and effort only. The argv a seat runs is answered in `launch` instead, as its process was executed with
 * it and held to a budget: every process of this user reads it in `/proc/<pid>/cmdline` already, and a seat
 * whose program draws nothing can be told apart by nothing else. The assistant text comes from a transcript
 * tail of up to 4 MiB, so it is held to `MAX_LAST_ASSISTANT_BYTES`: its newest end is kept, led by
 * `LAST_ASSISTANT_CUT_MARKER` when anything was cut. The run's pressure follows `launch`, only when something in it is
 * set, and then that its program changed scope, only when it did, so any other seat's reply is what it was before each.
 */
function statusObjectOf(status: StatusResult): JsonObject {
  const { process, screen, episode, declaration } = status;
  const result: JsonObject = {
    ...isolationFields(status.launch?.isolation),
    seat: status.seat,
    process: {
      pid: process.pid ?? null,
      hasExited: process.hasExited,
      exitCode: process.exitCode ?? null,
      signal: process.signal ?? null,
    },
    processSource: status.processSource,
    screen: screenSectionOf(screen),
    screenSource: status.screenSource,
    episode: episodeSectionOf(episode),
    episodeSource: status.episodeSource,
    declaration: declarationSectionOf(declaration),
    declarationSource: status.declarationSource,
    lastAssistant: {
      text: keepTail(status.lastAssistant.text, {
        maxBytes: MAX_LAST_ASSISTANT_BYTES,
        marker: LAST_ASSISTANT_CUT_MARKER,
      }),
      source: status.lastAssistant.source,
    },
  };
  const tail = {
    work: status.work ?? null,
    launch: writeSeatLaunchSection(status.launch),
    ...writeSeatClassificationFields(status),
    ...statusPressureFields(pressureOf(status.pressure)),
    ...changedScopeFields(status),
  };
  if (status.activity === undefined) {
    return { ...result, ...tail };
  }
  return {
    ...result,
    activity: activitySectionOf(status.activity),
    ...(!process.hasExited && status.lastOutputAt !== undefined && { lastOutputAt: status.lastOutputAt }),
    ...(!process.hasExited && status.silenceMs !== undefined && { silenceMs: status.silenceMs }),
    ...tail,
  };
}

async function runStatus(context: StatusContext, args: SeatArguments): Promise<VerbReply> {
  const { features } = context;
  const seat = parseSeatName(args.seat);
  if (!seat.ok) {
    return { kind: "refused", failure: invalidSeatNameFailure(args.seat) };
  }
  const status = await features.status.status(seat.value);
  if (!status.ok) {
    return { kind: "refused", failure: statusFailureOf(status.error) };
  }
  return { kind: "reply", result: statusObjectOf(status.value) };
}

/** `status` on a seat the daemon has no process for. */
export function statusFailureOf(failure: StatusFailure): WireFailure {
  return seatUnknownFailure(failure.seat);
}

/** The status block: one seat's sourced status object, over the status service. */
export interface StatusVerbPorts {
  readonly status: Pick<StatusService, "status">;
}

/** The status block's verbs, keyed by the protocol table's names. */
export interface StatusVerbs {
  readonly status: VerbHandler<SeatArguments, VerbReply>;
}

export function statusVerbs(features: StatusVerbPorts): StatusVerbs {
  return { status: handlerOf(features, { run: runStatus }) };
}
