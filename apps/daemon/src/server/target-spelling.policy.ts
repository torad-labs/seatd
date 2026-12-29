import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import type { VerbName } from "@seatd/protocol/verb-set.types";
import type { SeatName } from "#kernel/seat-name.ts";
import type { DispatchOutcome } from "./dispatch-outcome.types.ts";

/** How a call spelled the seat it reached: the name the seat was launched under, and the one the call used. */
interface TargetSpelling {
  readonly seat: SeatName;
  readonly spelled: SeatName;
}

function resultSpelled(result: JsonValue, spelling: TargetSpelling): JsonValue {
  if (isJsonObjectValue(result) && result.seat === spelling.seat) {
    return { ...result, seat: spelling.spelled };
  }
  return result;
}

/**
 * The outcome of a call that named a renamed seat by its new name, as the call named it (docs/architecture.md
 * section 5): its reply's `seat`, and the label of the stream it opens, which every frame of that stream carries,
 * since a client matches a reply and a stream's frames to the seat it asked for. `seatRename` answers the name the
 * seat has now, however the call named it. Every other outcome is as it is.
 */
export function spelledAsCalled(
  outcome: DispatchOutcome,
  call: { readonly verb: VerbName; readonly spelling: TargetSpelling | undefined },
): DispatchOutcome {
  const { verb, spelling } = call;
  if (spelling === undefined || verb === "seatRename") {
    return outcome;
  }
  switch (outcome.kind) {
    case "reply":
      return { ...outcome, result: resultSpelled(outcome.result, spelling) };
    case "attachStream":
    case "subscribeStream":
      return { ...outcome, label: spelling.spelled };
    default:
      return outcome;
  }
}
