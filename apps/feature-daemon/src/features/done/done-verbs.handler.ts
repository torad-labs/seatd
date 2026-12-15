import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { WireFailure } from "@seatd/protocol/protocol-result";
import type { DoneArguments } from "@seatd/protocol/verb-done";
import type { VerbReply } from "@seatd/protocol/verb-reply.types";
import type { ResultArguments } from "@seatd/protocol/verb-seat-result";
import { invalidSeatNameFailure } from "@seatd/protocol/wire-refusals";
import { formatSeatId, parseSeatId } from "#kernel/seat-id.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { handlerOf, type VerbContext, type VerbHandler } from "#kernel/verb-handler.ts";
import { refusalReason } from "./done.policy.ts";
import type { DoneReceipt, DoneService } from "./done.service.ts";
import type { DoneRecord, DoneRefusal, RecordedEnd, RunReading } from "./done.types.ts";

/** What the Done block takes from the root: the Done service. Absent, the daemon records no Done. */
interface DoneVerbPorts {
  readonly done?: DoneService | undefined;
}

const NO_DONE: WireFailure = { code: "BACKEND_DENIED", reason: "this daemon records no Done" };

function refusalOf(refusal: DoneRefusal): WireFailure {
  if (refusal.kind === "notASeat") {
    return { code: "PRINCIPAL_DENIED", reason: refusalReason(refusal) };
  }
  return { code: "BACKEND_DENIED", reason: refusalReason(refusal) };
}

/** A record's work id as a reply carries it: present only when the Done named one. */
function workOf(workId: string | undefined): JsonObject {
  if (workId === undefined) {
    return {};
  }
  return { workId };
}

function receiptJson(receipt: DoneReceipt): JsonObject {
  const { record } = receipt;
  return {
    seat: receipt.seat,
    episode: formatSeatId(record.episode),
    doneAt: record.doneAt,
    ...workOf(record.workId),
    repeated: receipt.isRepeated,
  };
}

/** A recorded Done, named as the call named the seat, like every other reading of a run. */
function doneJson(seat: SeatName, record: DoneRecord): JsonObject {
  return {
    state: "done",
    seat,
    episode: formatSeatId(record.episode),
    doneAt: record.doneAt,
    result: record.result,
    ...workOf(record.workId),
  };
}

function endJson(end: RecordedEnd): JsonObject {
  return { reason: end.reason, at: end.at, exitCode: end.exitCode ?? null, signal: end.signal ?? null };
}

function refusalNoteOf(lastRefusal: string | undefined): JsonObject {
  if (lastRefusal === undefined) {
    return {};
  }
  return { lastRefusal };
}

/** One run's answer on the wire. Absent facts are left out, never sent as guesses. */
function readingJson(reading: RunReading): JsonObject {
  switch (reading.state) {
    case "done":
      return doneJson(reading.seat, reading.record);
    case "running":
      return {
        state: "running",
        seat: reading.seat,
        episode: formatSeatId(reading.episode),
        ...workOf(reading.workId),
        ...refusalNoteOf(reading.lastRefusal),
      };
    case "exited":
      return {
        state: "exited",
        seat: reading.seat,
        episode: formatSeatId(reading.episode),
        end: endJson(reading.end),
      };
    default: {
      let episode: string | null = null;
      if (reading.episode !== undefined) {
        episode = formatSeatId(reading.episode);
      }
      return { state: "unknown", seat: reading.seat, episode, reason: reading.reason };
    }
  }
}

function runDone(context: VerbContext<DoneVerbPorts>, args: DoneArguments): Promise<VerbReply> {
  const { done } = context.features;
  if (done === undefined) {
    return Promise.resolve({ kind: "refused", failure: NO_DONE });
  }
  const outcome = done.done({
    principal: context.principal,
    result: args.result,
    workId: args.workId,
    connectionLost: context.connectionLost,
  });
  if (!outcome.ok) {
    return Promise.resolve({ kind: "refused", failure: refusalOf(outcome.error) });
  }
  return Promise.resolve({ kind: "reply", result: receiptJson(outcome.value) });
}

function runResult(context: VerbContext<DoneVerbPorts>, args: ResultArguments): Promise<VerbReply> {
  const { done } = context.features;
  if (done === undefined) {
    return Promise.resolve({ kind: "refused", failure: NO_DONE });
  }
  const seat = parseSeatName(args.seat);
  if (!seat.ok) {
    return Promise.resolve({ kind: "refused", failure: invalidSeatNameFailure(args.seat) });
  }
  let episode: ReturnType<typeof parseSeatId>;
  if (args.episode !== undefined) {
    episode = parseSeatId(args.episode);
    if (episode === undefined) {
      return Promise.resolve({
        kind: "refused",
        failure: { code: "MALFORMED", reason: "result episode must be a seat_<episode> id" },
      });
    }
  }
  return Promise.resolve({ kind: "reply", result: readingJson(done.read(seat.value, episode)) });
}

export interface DoneVerbs {
  readonly done: VerbHandler<DoneArguments, VerbReply>;
  readonly result: VerbHandler<ResultArguments, VerbReply>;
}

/** `done` and `result` (docs/architecture.md, "A seat's own Done"). */
export function doneVerbs(features: DoneVerbPorts): DoneVerbs {
  return {
    done: handlerOf(features, { run: runDone }),
    result: handlerOf(features, { run: runResult }),
  };
}
