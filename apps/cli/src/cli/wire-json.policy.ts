import { changedScopeFields } from "@seatd/protocol/changed-scope";
import { isolationFields } from "@seatd/protocol/isolation-summary";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { presentClassificationFields } from "@seatd/protocol/seat-classification";
import type { SeatLaunchSection } from "@seatd/protocol/seat-launch";
import { statusPressureFields } from "@seatd/protocol/status-pressure";
import type {
  DeclareResult,
  RecoverResult,
  StartResult,
  UndeclareResult,
} from "@seatd/protocol/verb-results-lifecycle";
import type { DeliveryStatusResult, SendMessageResult } from "@seatd/protocol/verb-results-messaging";
import type { KillResult, ReadScreenResult } from "@seatd/protocol/verb-results-seat-input";
import type {
  StatusActivity,
  StatusDeclaration,
  StatusEpisode,
  StatusResult,
  StatusScreen,
} from "@seatd/protocol/verb-results-status";
import type { WhoamiResult } from "@seatd/protocol/verb-whoami";

/**
 * What `--json` prints as `result`: the shape the daemon put on the wire (docs/cli-reference.md),
 * not the typed names the client reads it into. A script that reads these keys keeps working if the
 * client library is renamed. A field the daemon left unset is `null`, as it is on the wire.
 */

function orNull<Value extends JsonValue>(value: Value | undefined): Value | null {
  return value ?? null;
}

/** The screen section: its hash and any missing-output flag, or `null` where the seat has no screen yet. */
function screenWire(screen: StatusScreen | undefined): JsonObject | null {
  if (screen === undefined) {
    return null;
  }
  if (screen.isIncomplete === true) {
    return { hash: screen.hash, isIncomplete: true };
  }
  return { hash: screen.hash };
}

/** The episode section: its label and when it started, or `null` for a seat with no labeled episode. */
function episodeWire(episode: StatusEpisode | undefined): JsonObject | null {
  if (episode === undefined) {
    return null;
  }
  return { label: orNull(episode.label), startedAt: episode.startedAt };
}

/** The declaration section: what `status` shows of it, or `null` where there is none or it cannot be read. */
function declarationWire(declaration: StatusDeclaration | undefined): JsonObject | null {
  if (declaration === undefined) {
    return null;
  }
  return {
    provider: declaration.provider,
    workDir: declaration.workDir,
    model: orNull(declaration.model),
    effort: declaration.effort,
  };
}

/** Null where the daemon named none: a row that did not fail this way, or a daemon built before the field. */
function namedOrNull(value: string): string | null {
  if (value === "unknown") {
    return null;
  }
  return value;
}

/** A recovered row's warnings, as the daemon sent them: only for a seat whose start warned. */
function warningsField(warnings: readonly string[] | undefined): JsonObject {
  if (warnings === undefined) {
    return {};
  }
  return { warnings: [...warnings] };
}

/** The activity section: what the seat is doing, and what that was judged from. */
function statusActivityWire(activity: StatusActivity): JsonObject {
  const wire: JsonObject = {
    state: activity.state,
    source: activity.source,
    observedAt: activity.observedAt,
    lastOutputAt: activity.lastOutputAt ?? null,
    ...(activity.silenceMs !== undefined && { silenceMs: activity.silenceMs }),
  };
  if (activity.evidence === undefined) {
    return wire;
  }
  return {
    ...wire,
    evidence: {
      ...activity.evidence,
      cpuDeltaTicks: activity.evidence.cpuDeltaTicks ?? null,
      uncertainties: [...activity.evidence.uncertainties],
    },
  };
}

export function declareWire(result: DeclareResult): JsonObject {
  return { seat: result.seat, updated: result.isUpdated };
}

export function undeclareWire(result: UndeclareResult): JsonObject {
  return { seat: result.seat, removed: result.isRemoved };
}

/** The run a launch started, as `seat_<episode>`, under its wire key; nothing from a daemon that names none. */
export function launchedEpisodeWire(result: { readonly episode?: string | undefined }): JsonObject {
  if (result.episode === undefined) {
    return {};
  }
  return { episode: result.episode };
}

/**
 * `start`, `resume` and `restart`. The spawn token is the seat's own credential and is left out: the
 * caller drove the lifecycle with its own token, and has no use for the seat's. A running extension's
 * fields follow under their own keys, as the daemon sent them.
 */
export function startedWire(result: StartResult): JsonObject {
  return {
    seat: result.seat,
    pid: result.pid,
    wakeSent: result.isWakeSent,
    warnings: [...result.warnings],
    ...launchedEpisodeWire(result),
    // Built from entries, so a key such as __proto__ stays a key.
    ...Object.fromEntries(result.extensionFields),
  };
}

export function stoppedWire(result: KillResult): JsonObject {
  return { killed: result.isKilled };
}

export function recoverWire(result: RecoverResult): JsonObject {
  return {
    recovered: result.recovered.map((row) => ({
      seat: row.seat,
      pid: row.pid,
      wakeSent: row.isWakeSent,
      ...warningsField(row.warnings),
    })),
    failed: result.failed.map((row) => ({ seat: row.seat, reason: row.reason })),
  };
}

/** The caller's kind follows its seat field when the daemon sent one, behind `whoami-kind`. */
export function whoamiWire(result: WhoamiResult): JsonObject {
  if (result.kind === undefined) {
    return { seat: result.seat };
  }
  return { seat: result.seat, kind: result.kind };
}

export function readScreenWire(result: ReadScreenResult): JsonObject {
  if ("frame" in result) {
    return { frame: result.frame, hash: result.hash };
  }
  return { unchanged: true, hash: result.hash };
}

export function sendMessageWire(result: SendMessageResult): JsonObject {
  return { messageId: result.messageId, state: result.state };
}

/** The outbox row in camelCase, with `null` for the columns that are unset. */
export function deliveryRowWire(row: DeliveryStatusResult): JsonObject {
  return {
    messageId: row.messageId,
    sender: row.sender,
    recipient: row.recipient,
    text: row.text,
    normalizedHash: row.normalizedHash,
    idempotencyKey: orNull(row.idempotencyKey),
    state: row.state,
    attempts: row.attempts,
    failureReason: orNull(row.failureReason),
    baselineBytes: orNull(row.baselineBytes),
    priorMatches: row.priorMatches,
    enqueuedAt: row.enqueuedAt,
    updatedAt: row.updatedAt,
    lastCheck: orNull(row.lastCheck),
    route: namedOrNull(row.route),
    failureKind: namedOrNull(row.failureKind),
    waitsFor: namedOrNull(row.waitsFor),
  };
}

/**
 * The `status` object: every section names its source, and a section the daemon had nothing for is `null`. A stored
 * declaration the daemon cannot read is a null section with the source `damaged`.
 */
export function statusWire(result: StatusResult): JsonObject {
  const wire: JsonObject = {
    ...isolationFields(result.isolation),
    seat: result.seat,
    process: {
      pid: orNull(result.process.pid),
      hasExited: result.process.hasExited,
      exitCode: orNull(result.process.exitCode),
      signal: orNull(result.process.signal),
    },
    processSource: result.processSource,
    screen: screenWire(result.screen),
    screenSource: result.screenSource,
    episode: episodeWire(result.episode),
    episodeSource: result.episodeSource,
    declaration: declarationWire(result.declaration),
    declarationSource: result.declarationSource,
    lastAssistant: { text: result.lastAssistant.text, source: result.lastAssistant.source },
  };
  // The run's pressure follows `launch`, then the change of scope, as the daemon sent them, and each is left out where
  // the daemon left it out.
  const tail: JsonObject = {
    work: orNull(result.work),
    launch: launchWire(result.launch),
    ...presentClassificationFields(result),
    ...statusPressureFields(result.pressure),
    ...changedScopeFields(result),
  };
  if (result.activity === undefined) {
    return { ...wire, ...tail };
  }
  return {
    ...wire,
    activity: statusActivityWire(result.activity),
    ...(result.lastOutputAt !== undefined && { lastOutputAt: result.lastOutputAt }),
    ...(result.silenceMs !== undefined && { silenceMs: result.silenceMs }),
    ...tail,
  };
}

/**
 * The `launch` section as the daemon sent it, or null from a daemon that predates it or had none: what the seat
 * runs, where, who started it and since when, after `work`.
 */
export function launchWire(launch: SeatLaunchSection | undefined): JsonValue {
  if (launch === undefined) {
    return null;
  }
  let argv: JsonValue = null;
  if (launch.argv !== undefined) {
    argv = [...launch.argv];
  }
  return {
    argv,
    isArgvCut: launch.isArgvCut,
    workDir: launch.workDir,
    requester: orNull(launch.requester),
    startedAt: orNull(launch.startedAt),
  };
}
