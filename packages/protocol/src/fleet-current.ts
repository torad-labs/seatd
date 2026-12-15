import { isJsonObjectValue } from "./field-readers.ts";
import { count, key, label, only } from "./fleet-fields.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";

/**
 * A seat's read-only view of its own active assignment. The one version this build speaks is named by the
 * capability, the request and the reply alike, so a peer of another version is refused, never guessed at.
 */
const FLEET_CURRENT_CAPABILITY = "fleet-current-v1";
const FLEET_CURRENT_VERSION = 1;

const STATES = ["pending", "assigned", "working", "blocked"] as const;
const STATE_NAMES: readonly string[] = STATES;
const SEAT_GENERATION = /^seat_[1-9][0-9]*$/u;
/** The only fields a view carries, in the order it prints them. */
const FIELDS = [
  "id",
  "seatId",
  "attempt",
  "revision",
  "updatedAt",
  "goal",
  "criteria",
  "state",
  "pendingCount",
  "failedCount",
  "budgetExhausted",
] as const;

/** A wire flag whose name the contract fixes, so it carries no is or has prefix. */
type WireFlag = boolean;

/**
 * `id`, `seatId` and `attempt` pin the view to one claim of one seat generation; a consumer that shows the
 * view to a model strips them. `goal` and `criteria` are the short labels the assignment was recorded with.
 * `revision` orders changes to this task, independent of its state clock. `pendingCount` counts unverified
 * prerequisites; `failedCount` counts the failed or cancelled subset. Neither identifies a prerequisite.
 */
interface FleetCurrentWork extends JsonObject {
  readonly id: string;
  readonly seatId: string;
  readonly attempt: number;
  readonly revision: number;
  readonly updatedAt: number;
  readonly goal: string;
  readonly criteria: string;
  readonly state: (typeof STATES)[number];
  readonly pendingCount: number;
  readonly failedCount: number;
  readonly budgetExhausted: WireFlag;
}

interface FleetCurrentRequest extends JsonObject {
  readonly version: typeof FLEET_CURRENT_VERSION;
}

interface FleetCurrentReply extends JsonObject {
  readonly version: typeof FLEET_CURRENT_VERSION;
  readonly current: FleetCurrentWork;
}

function isFleetCurrentWork(row: JsonValue | undefined): row is FleetCurrentWork {
  return (
    isJsonObjectValue(row) &&
    only(row, FIELDS) &&
    key(row.id) &&
    typeof row.seatId === "string" &&
    SEAT_GENERATION.test(row.seatId) &&
    count(row.attempt) &&
    row.attempt > 0 &&
    count(row.revision) &&
    row.revision > 0 &&
    count(row.updatedAt) &&
    label(row.goal) &&
    label(row.criteria) &&
    typeof row.state === "string" &&
    STATE_NAMES.includes(row.state) &&
    count(row.pendingCount) &&
    count(row.failedCount) &&
    row.failedCount <= row.pendingCount &&
    typeof row.budgetExhausted === "boolean"
  );
}

/** The view rebuilt from its allowlisted fields alone, in contract order. */
function canonical(work: FleetCurrentWork): FleetCurrentWork {
  return {
    id: work.id,
    seatId: work.seatId,
    attempt: work.attempt,
    revision: work.revision,
    updatedAt: work.updatedAt,
    goal: work.goal,
    criteria: work.criteria,
    state: work.state,
    pendingCount: work.pendingCount,
    failedCount: work.failedCount,
    budgetExhausted: work.budgetExhausted,
  };
}

function parseFleetCurrentRequest(args: JsonObject | undefined): ParseResult<FleetCurrentRequest> {
  if (args !== undefined && only(args, ["version"]) && args.version === FLEET_CURRENT_VERSION) {
    return ok({ version: FLEET_CURRENT_VERSION });
  }
  return malformed("unsupported fleet current request: send exactly version 1 and nothing else");
}

function readFleetCurrentReply(result: JsonValue): ParseResult<FleetCurrentReply> {
  if (
    isJsonObjectValue(result) &&
    only(result, ["version", "current"]) &&
    result.version === FLEET_CURRENT_VERSION &&
    isFleetCurrentWork(result.current)
  ) {
    return ok({ version: FLEET_CURRENT_VERSION, current: canonical(result.current) });
  }
  return malformed("invalid fleet current reply");
}

export type { FleetCurrentReply, FleetCurrentRequest, FleetCurrentWork };
export {
  FLEET_CURRENT_CAPABILITY,
  FLEET_CURRENT_VERSION,
  isFleetCurrentWork,
  parseFleetCurrentRequest,
  readFleetCurrentReply,
};
