import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { WireFailure } from "@seatd/protocol/protocol-result";
import type { ActivityHistoryArguments } from "@seatd/protocol/verb-activity-history";
import type { VerbReply } from "@seatd/protocol/verb-reply.types";
import { invalidSeatNameFailure, seatUnknownFailure } from "@seatd/protocol/wire-refusals";
import type { NamedSeatsFailure } from "#kernel/named-seats.ts";
import { handlerOf, type VerbContext, type VerbHandler } from "#kernel/verb-handler.ts";
import type { ActivityHistoryService, SeatActivityHistory } from "./activity-history.service.ts";
import type { ActivityChange } from "./activity-recorder.service.ts";

/** What the history verb takes from the root: the history service. */
interface HistoryVerbPorts {
  readonly activityHistory: ActivityHistoryService;
}

function changeJson(change: ActivityChange): JsonObject {
  return { state: change.state, at: change.at };
}

/** A seat's record on the wire: the change in force before the window is null when there is none. */
function historyJson(history: SeatActivityHistory): JsonObject {
  let held: JsonObject | null = null;
  if (history.held !== undefined) {
    held = changeJson(history.held);
  }
  return { seat: history.seat, since: history.since, held, changes: history.changes.map(changeJson) };
}

/** The seats the call names: its one target seat, its list, or none for every seat. */
function namesOf(args: ActivityHistoryArguments): readonly string[] | undefined {
  if ("seat" in args) {
    return [args.seat];
  }
  return args.seats;
}

/** A named seat refused, in the words every verb that names a seat uses. */
function historyRefusal(failure: NamedSeatsFailure): WireFailure {
  if (failure.kind === "unknownSeat") {
    return seatUnknownFailure(failure.seat);
  }
  return invalidSeatNameFailure(failure.name);
}

async function runActivityHistory(
  context: VerbContext<HistoryVerbPorts>,
  args: ActivityHistoryArguments,
): Promise<VerbReply> {
  const histories = await context.features.activityHistory.historiesOf({
    names: namesOf(args),
    sinceMinutes: args.sinceMinutes,
  });
  if (!histories.ok) {
    return { kind: "refused", failure: historyRefusal(histories.error) };
  }
  return { kind: "reply", result: { seats: histories.value.map(historyJson) } };
}

interface HistoryVerbs {
  readonly activityHistory: VerbHandler<ActivityHistoryArguments, VerbReply>;
}

/** `activityHistory` (docs/agent-integration.md): it reads the record, and never types into or changes a seat. */
function historyVerbs(features: HistoryVerbPorts): HistoryVerbs {
  return { activityHistory: handlerOf(features, { run: runActivityHistory }) };
}

export type { HistoryVerbs };
export { historyVerbs };
