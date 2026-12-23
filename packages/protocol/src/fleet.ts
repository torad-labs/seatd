import { isJsonObjectValue } from "./field-readers.ts";
import {
  assignment,
  cost,
  count,
  dependencies,
  type FleetCheck,
  type FleetIntervention,
  fleetCheckVerifier,
  intervention,
  isCheck,
  isFailedCheck,
  key,
  label,
  matchesFleetArtifact,
  only,
  rows,
  seatReference,
  validUsage,
} from "./fleet-fields.ts";
import { isHostSession } from "./host-session.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";

const FLEET_CAPABILITY = "fleet-v1";
const MAX_WAIT = 300_000;
const MAX_INTERVENTIONS = 64;
const RECOVERIES = ["reconnected", "interrupted", "exited", "replaced", "unavailable", "survived"] as const;
const RECOVERY_NAMES: readonly string[] = RECOVERIES;
const STATES = [
  "pending",
  "assigned",
  "working",
  "blocked",
  "reported",
  "verified",
  "failed",
  "cancelled",
] as const;
const STATE_NAMES: readonly string[] = STATES;
const ACTIVITIES = ["working", "waiting", "idle", "unknown", "dead"];

interface Assignment {
  readonly action: "assign";
  readonly id: string;
  readonly seat: string;
  readonly goal: string;
  readonly criteria: string;
  readonly parent?: string;
  readonly dependsOn?: readonly string[];
  readonly budgetTokens?: number;
}

type Update = { readonly id: string; readonly attempt: number } & (
  | { readonly action: "dispatch"; readonly text: string }
  | { readonly action: "approve-budget"; readonly budgetTokens: number }
  | { readonly action: "retry"; readonly seat: string }
  | { readonly action: "work" }
  | { readonly action: "cancel" }
  | { readonly action: "archive" }
  | { readonly action: "block"; readonly reason: string }
  | { readonly action: "fail"; readonly reason: string }
  | { readonly action: "report"; readonly artifact: string }
  | ({ readonly action: "check-failed"; readonly exitCode: number } & Pick<FleetCheck, "commit" | "digest">)
  | { readonly action: "verify"; readonly verifier: string; readonly check?: FleetCheck }
);

type FleetRequest =
  | Readonly<Assignment>
  | Update
  | { readonly action: "show"; readonly id: string; readonly attempt: number }
  | { readonly action: "snapshot" }
  | { readonly action: "watch"; readonly after: string; readonly timeoutMs: number };

type FleetTask = Omit<Assignment, "action" | "dependsOn"> & {
  readonly seatId: string;
  readonly deliverySeatId?: string;
  readonly attempt: number;
  readonly state: (typeof STATES)[number];
  readonly dependsOn: readonly string[];
  readonly pendingOn?: readonly string[];
  readonly messageId?: string;
  readonly deliveryState?: string;
  readonly humanWaitMs?: number;
  readonly artifact?: string;
  readonly reason?: string;
  readonly verifier?: string;
  /** The first attestation stays intact even when an independent check is added later. */
  readonly check?: FleetCheck;
  readonly recovery?: (typeof RECOVERIES)[number];
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly tokens?: number;
  readonly costUsd?: number;
  readonly contextTokens?: number;
  readonly meteredMs?: number;
  readonly provenances?: readonly string[];
  readonly workingMs: number;
  readonly blockedMs: number;
  readonly corrections: number;
};

interface FleetSeat extends JsonObject {
  readonly seat: string;
  readonly id: string;
  readonly activity: string;
  readonly observedAt: number | null;
  readonly process: "running" | "exited" | "starting" | "stopping";
  readonly isPipe: boolean;
  readonly hostSession?: string;
  readonly isMetered: boolean;
  readonly questions: number | null;
  readonly approvals?: number | null;
  readonly humanWaitMs?: number | null;
  readonly source?: string;
  readonly uncertainty?: string;
  readonly tokens: number | null;
  readonly costUsd: number | null;
  readonly contextTokens: number | null;
}

interface FleetChange extends JsonObject {
  readonly seq: number;
  readonly kind: string;
  readonly id: string;
  readonly at: number;
}

const BASE = ["action", "id", "attempt"];
function update(row: JsonObject): boolean {
  if (!(key(row.id) && count(row.attempt) && row.attempt > 0)) {
    return false;
  }
  switch (row.action) {
    case "dispatch":
      return only(row, [...BASE, "text"]) && typeof row.text === "string" && row.text.trim() !== "";
    case "approve-budget":
      return only(row, [...BASE, "budgetTokens"]) && count(row.budgetTokens) && row.budgetTokens > 0;
    case "show":
    case "work":
    case "archive":
    case "cancel":
      return only(row, BASE);
    case "block":
    case "fail":
      return only(row, [...BASE, "reason"]) && label(row.reason);
    case "report":
      return only(row, [...BASE, "artifact"]) && label(row.artifact);
    case "check-failed":
      return only(row, [...BASE, "exitCode", "commit", "digest"]) && isFailedCheck(row);
    case "verify":
      return (
        only(row, [...BASE, "verifier", "check"]) &&
        label(row.verifier) &&
        (row.check === undefined || (isCheck(row.check) && row.verifier === fleetCheckVerifier(row.check)))
      );
    case "retry":
      return only(row, [...BASE, "seat"]) && seatReference(row.seat);
    default:
      return false;
  }
}

function request(row: JsonObject): row is JsonObject & FleetRequest {
  switch (row.action) {
    case "snapshot":
      return only(row, ["action"]);
    case "watch":
      return (
        only(row, ["action", "after", "timeoutMs"]) &&
        label(row.after) &&
        count(row.timeoutMs) &&
        row.timeoutMs <= MAX_WAIT
      );
    case "assign":
      return (
        only(row, ["action", "id", "seat", "goal", "criteria", "parent", "dependsOn", "budgetTokens"]) &&
        assignment(row)
      );
    default:
      return update(row);
  }
}

function parseFleetRequest(args: JsonObject | undefined): ParseResult<FleetRequest> {
  if (args !== undefined && request(args)) {
    return ok(args);
  }
  return malformed("invalid fleet request: check task ID, attempt, dependencies and short labels");
}

function provenance(row: JsonObject): boolean {
  return (
    (row.recovery === undefined ||
      (typeof row.recovery === "string" && RECOVERY_NAMES.includes(row.recovery))) &&
    (row.check === undefined ||
      (row.state === "verified" && label(row.verifier) && matchesFleetArtifact(row.check, row.artifact)))
  );
}

function task(row: JsonValue): row is JsonObject & FleetTask {
  return (
    isJsonObjectValue(row) &&
    assignment(row) &&
    provenance(row) &&
    label(row.seatId) &&
    (row.deliverySeatId === undefined || key(row.deliverySeatId)) &&
    Array.isArray(row.dependsOn) &&
    typeof row.state === "string" &&
    STATE_NAMES.includes(row.state) &&
    count(row.attempt) &&
    row.attempt > 0 &&
    count(row.createdAt) &&
    count(row.updatedAt) &&
    count(row.workingMs) &&
    count(row.blockedMs) &&
    count(row.corrections) &&
    (row.messageId === undefined || key(row.messageId)) &&
    (row.deliveryState === undefined || label(row.deliveryState)) &&
    (row.humanWaitMs === undefined || count(row.humanWaitMs)) &&
    (row.pendingOn === undefined || dependencies(row.pendingOn, row.id)) &&
    (row.tokens === undefined || count(row.tokens)) &&
    validUsage(row) &&
    [row.artifact, row.reason, row.verifier].every((field) => field === undefined || label(field))
  );
}

function seat(row: JsonValue): row is JsonObject & FleetSeat {
  return (
    isJsonObjectValue(row) &&
    seatReference(row.seat) &&
    seatReference(row.id) &&
    typeof row.activity === "string" &&
    ACTIVITIES.includes(row.activity) &&
    (row.process === "running" ||
      row.process === "exited" ||
      row.process === "starting" ||
      row.process === "stopping") &&
    [row.approvals, row.humanWaitMs].every(
      (field) => field === undefined || field === null || count(field),
    ) &&
    [row.source, row.uncertainty].every((field) => field === undefined || label(field)) &&
    typeof row.isPipe === "boolean" &&
    (row.hostSession === undefined ||
      (typeof row.hostSession === "string" && isHostSession(row.hostSession))) &&
    typeof row.isMetered === "boolean" &&
    [row.questions, row.tokens, row.contextTokens, row.observedAt].every(
      (field) => field === null || count(field),
    ) &&
    (row.costUsd === null || cost(row.costUsd))
  );
}

function change(row: JsonValue): row is JsonObject & FleetChange {
  return (
    isJsonObjectValue(row) && count(row.seq) && label(row.kind) && seatReference(row.id) && count(row.at)
  );
}

interface FleetSnapshot {
  readonly cursor: string;
  readonly isReset: boolean;
  readonly seats: readonly FleetSeat[];
  readonly tasks: readonly FleetTask[];
  readonly events: readonly FleetChange[];
  readonly interventions?: readonly FleetIntervention[];
}
type FleetReply = FleetSnapshot | { readonly task: FleetTask };

function readFleetReply(result: JsonValue): ParseResult<JsonObject & FleetReply> {
  if (isJsonObjectValue(result)) {
    if (result.task !== undefined && only(result, ["task"]) && task(result.task)) {
      return ok({ task: result.task });
    }
    const { cursor, isReset, seats, tasks, events, interventions } = result;
    if (
      label(cursor) &&
      typeof isReset === "boolean" &&
      rows(seats, seat) &&
      rows(tasks, task) &&
      rows(events, change) &&
      (interventions === undefined ||
        (rows(interventions, intervention) && interventions.length <= MAX_INTERVENTIONS))
    ) {
      return ok({
        cursor,
        isReset,
        seats,
        tasks,
        events,
        ...(interventions !== undefined && { interventions }),
      });
    }
  }
  return malformed("invalid fleet reply");
}

export type { FleetChange, FleetRequest, FleetSeat, FleetSnapshot, FleetTask };
export { FLEET_CAPABILITY, parseFleetRequest, readFleetReply };
