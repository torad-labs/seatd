import { changedScopeFields } from "@seatd/protocol/changed-scope";
import { buildOkFrame } from "@seatd/protocol/frame-builders";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { MAX_FRAME_BYTES } from "@seatd/protocol/limits";
import { DEFAULT_SEAT_KIND, writeSeatClassificationFields } from "@seatd/protocol/seat-classification";
import { writeSeatLaunchSection } from "@seatd/protocol/seat-launch";
import type { VerbReply } from "@seatd/protocol/verb-reply.types";
import type { ActivityState } from "#kernel/activity-record.ts";
import { isSeatVisibleToRealm } from "#kernel/realm.policy.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { VerbContext } from "#kernel/verb-handler.ts";
import type { SeatService, SeatSummary } from "./seat.service.ts";
import { signalNumberOf } from "./seat-signal-number.service.ts";

const UTF8_ENCODER = new TextEncoder();

function nonDefaultClassificationFields(row: SeatSummary): JsonObject {
  let json: JsonObject = {};
  if (row.kind !== undefined && row.kind !== DEFAULT_SEAT_KIND) {
    json = { ...json, kind: row.kind };
  }
  if (row.isEphemeral === true) {
    json = { ...json, ephemeral: true };
  }
  const tagEntries = Object.entries(row.tags ?? {});
  if (tagEntries.length > 0) {
    json = { ...json, tags: Object.fromEntries(tagEntries) };
  }
  return json;
}

function lineageFieldsOf(row: SeatSummary, inbox: string | undefined): JsonObject {
  let json: JsonObject = {};
  if (inbox !== undefined) {
    json = { ...json, inbox };
  }
  if (row.hostSession !== undefined) {
    json = { ...json, hostSession: row.hostSession };
  }
  if (row.launch?.requester !== undefined) {
    json = { ...json, requester: row.launch.requester };
  }
  if (row.id !== undefined) {
    json = { ...json, id: row.id };
  }
  return json;
}

function activeTelemetryFields(row: SeatSummary, listed: ListedActivityOfRow): JsonObject {
  if (row.hasExited) {
    return {};
  }
  return {
    ...(listed.lastOutputAt !== undefined && { lastOutputAt: listed.lastOutputAt }),
    ...(listed.silenceMs !== undefined && { silenceMs: listed.silenceMs }),
  };
}

/**
 * A `list` row: the legacy's fields first, as they always were, then what this port added after them, so a
 * client built before reads the row as it did.
 */
function listRowBaseOf(row: SeatSummary, listed: ListedActivityOfRow, inbox: string | undefined): JsonObject {
  // A seat renamed while its process runs is listed by the name it is called by.
  let json: JsonObject = { seat: row.name, pid: row.pid ?? 0, exited: row.hasExited };
  if (row.episodeLabel !== undefined) {
    json = { ...json, episodeLabel: row.episodeLabel };
  }
  if (row.exit?.code !== undefined) {
    json = { ...json, exitCode: row.exit.code };
  }
  if (row.exit?.signal !== undefined) {
    json = { ...json, signal: signalNumberOf(row.exit.signal) };
  }
  if (row.workDir !== undefined) {
    json = { ...json, workDir: row.workDir };
  }
  if (row.group !== undefined) {
    json = { ...json, group: row.group };
  }
  json = { ...json, activity: listed.reported };
  if (row.work !== undefined) {
    json = { ...json, work: row.work };
  }
  if (row.isPipe) {
    json = { ...json, io: "pipe" };
  }
  if (row.name !== row.seat) {
    // The name its process carries in SEATD_SEAT, which still reaches it.
    json = { ...json, launchedAs: row.seat };
  }
  if (listed.assessed !== undefined) {
    // What the daemon assessed, `unknown` included, where `activity` says working for it.
    json = { ...json, assessedActivity: listed.assessed };
  }
  json = { ...json, ...lineageFieldsOf(row, inbox), ...activeTelemetryFields(row, listed) };
  if (row.launch?.isolation !== undefined) {
    json = { ...json, isolation: { ...row.launch.isolation }, launch: writeSeatLaunchSection(row.launch) };
  }
  return json;
}

/** What a row carries of a seat's one reading: the protocol-1 word, the assessed state, and its program's scope. */
interface ListedActivityOfRow {
  readonly reported: ActivityState;
  readonly assessed: ActivityState | undefined;
  readonly hasChangedScope: boolean;
  readonly lastOutputAt?: number | undefined;
  readonly silenceMs?: number | undefined;
}

/** What a row carries of a seat that was not read. */
const NOT_READ: ListedActivityOfRow = { reported: "unknown", assessed: undefined, hasChangedScope: false };

/**
 * What `list` reads: the seats the service holds, the activity `status` reports for each of them and whether its
 * program changed scope, and where each one's turn-inbox socket is. A daemon with no inbox sockets gives no
 * `inboxOf`, and no row has the field.
 */
export interface SeatListPorts {
  readonly seats: Pick<SeatService, "list">;
  readonly status: {
    listedActivitiesOf(seats: readonly SeatName[]): Promise<readonly ListedActivityOfRow[]>;
  };
  inboxOf?(name: SeatName): string | undefined;
}

/**
 * The legacy's list (`server/Dispatch.kt`, `pty/Lifecycle.kt:897`): protocol 1 always carries `pid`
 * as a number, and 0 when the seat has none yet, a spawning row before its process exists. `status`
 * is a port verb whose absent fields are all `null`, so it reports the same missing pid as `null`. A caller of list
 * treats 0 as "no pid", never as a kill target. The signal is the number the seat died from, by the same table as an
 * attach's exit frame. Each row's activity is the state `status` would report, read here for every seat at once (with
 * the assessed state beside it when the daemon took a reading), so one call answers for the whole fleet and no caller
 * asks `status` seat by seat. Each row answers its own seat's newest reading, whichever seat's reading the call waited
 * for.
 */
export async function runList(context: VerbContext<SeatListPorts>): Promise<VerbReply> {
  const { seats, status, inboxOf } = context.features;
  const summaries = seats.list().filter((row) => isSeatVisibleToRealm(context.realm, row.seat, row.group));
  const activities = await status.listedActivitiesOf(summaries.map((row) => row.seat));
  const rowsWith = (classificationFields: (row: SeatSummary) => JsonObject): JsonObject[] =>
    summaries.map((row, index) => {
      const listed = activities[index] ?? NOT_READ;
      return {
        ...listRowBaseOf(row, listed, inboxOf?.(row.name)),
        ...classificationFields(row),
        ...changedScopeFields(listed),
      };
    });
  const fullRows = rowsWith(writeSeatClassificationFields);
  const { byteLength } = UTF8_ENCODER.encode(JSON.stringify(buildOkFrame({ seats: fullRows })));
  if (byteLength <= MAX_FRAME_BYTES) {
    return { kind: "reply", result: { seats: fullRows } };
  }
  // Keep previously fitting large rosters inside MAX_FRAME_BYTES by omitting default classification fields.
  return { kind: "reply", result: { seats: rowsWith(nonDefaultClassificationFields) } };
}
