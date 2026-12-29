import { isJsonObjectValue } from "./field-readers.ts";
import { count, key, only, seatReference } from "./fleet-fields.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import type { ManagedRestore } from "./managed-restore.types.ts";
import { ok, type ParseResult } from "./protocol-result.ts";
import { isSeatEpisodeId } from "./seat-episode-id.ts";
import { parseSeatPlacement } from "./seat-placement.ts";
import { isBindingMode } from "./verb-spec.ts";

/*
 * The fields of a managed launch (`managed-pipes.ts`): its template, the group it is placed in, whether it comes back,
 * and the holder of its session that it takes the session from.
 */

const MAX_NAME = 512;
function word(value: unknown): value is string {
  return (
    typeof value === "string" && value.length > 0 && value.length <= MAX_NAME && !value.includes("\u0000")
  );
}
function validCwd(value: unknown): boolean {
  return typeof value === "string" && value.startsWith("/") && !value.includes("\u0000");
}
function template(value: JsonValue | undefined): boolean {
  return (
    isJsonObjectValue(value) &&
    only(value, ["id", "cwd", "workspace", "argv", "adapter"]) &&
    word(value.id) &&
    word(value.adapter) &&
    validCwd(value.cwd) &&
    (value.workspace === "isolated" || value.workspace === "shared") &&
    Array.isArray(value.argv) &&
    value.argv[0] !== "" &&
    value.argv.length > 0 &&
    value.argv.every((arg: unknown) => typeof arg === "string" && !arg.includes("\u0000"))
  );
}
function exactTarget(value: unknown): boolean {
  return word(value) && value !== "host" && value.indexOf("*") === -1;
}

function partitionOf(grant: JsonObject): boolean {
  if (grant.mode === "partitioned") {
    return exactTarget(grant.partition);
  }
  return grant.partition === undefined;
}

function delegated(row: JsonObject): boolean {
  const policy = row.realmPolicy;
  if (policy === undefined) {
    return true;
  }
  if (
    row.scoped !== true ||
    !isJsonObjectValue(policy) ||
    !only(policy, ["grants"]) ||
    !Array.isArray(policy.grants)
  ) {
    return false;
  }
  return policy.grants.every(
    (grant: JsonValue) =>
      isJsonObjectValue(grant) &&
      only(grant, ["target", "mode", "partition", "relation"]) &&
      seatReference(grant.target) &&
      exactTarget(grant.target) &&
      typeof grant.mode === "string" &&
      isBindingMode(grant.mode) &&
      (grant.relation === undefined || grant.relation === "granted") &&
      partitionOf(grant),
  );
}

/** Whether a launch holds what it needs and nothing else, whatever its key is. */
function launchFields(row: JsonObject): boolean {
  return (
    only(row, [
      "op",
      "launchKey",
      "session",
      "seat",
      "group",
      "restore",
      "scoped",
      "realmPolicy",
      "takeOver",
      "template",
    ]) &&
    word(row.session) &&
    seatReference(row.seat) &&
    (row.group === undefined || typeof row.group === "string") &&
    (row.restore === undefined || row.restore === true) &&
    (row.scoped === undefined || row.scoped === true) &&
    (row.takeOver === undefined || word(row.takeOver)) &&
    delegated(row) &&
    template(row.template)
  );
}
/** A launch with its group read as every launch's is, so a null one is no group in what is frozen and compared. */
function launchPlaced(row: JsonObject): ParseResult<JsonObject> {
  const placement = parseSeatPlacement(row);
  if (!placement.ok) {
    return placement;
  }
  const { group: _sent, ...rest } = row;
  const { group } = placement.value;
  return ok({ ...rest, ...(group !== undefined && { group }) });
}

const STATUS = ["reserved", "registered", "ready", "exited", "failed", "retiring", "settled"] as const;
function attempt(value: JsonObject): boolean {
  return key(value.id) && count(value.attempt) && value.attempt > 0;
}
function binding(row: JsonObject): boolean {
  return (
    isSeatEpisodeId(row.episode) &&
    isSeatEpisodeId(row.origin) &&
    word(row.source) &&
    count(row.generation) &&
    count(row.child)
  );
}
type LaunchStatus = (typeof STATUS)[number];
const LAUNCH_STATES: readonly string[] = STATUS;
const RESTORE_STATES: ReadonlySet<string> = new Set<ManagedRestore["state"]>(["armed", "waiting", "ended"]);
function restoration(value: JsonValue | undefined): boolean {
  return (
    value === undefined ||
    (isJsonObjectValue(value) &&
      word(value.state) &&
      RESTORE_STATES.has(value.state) &&
      count(value.starts) &&
      count(value.limit))
  );
}
function scopedBinding(row: JsonObject): boolean {
  const value = row.binding;
  if (value === undefined) {
    return row.scoped !== true || row.status !== "ready";
  }
  return (
    isJsonObjectValue(value) &&
    only(value, ["launch", "realm", "child", "generation"]) &&
    word(value.launch) &&
    word(value.child) &&
    count(value.generation) &&
    value.generation > 0 &&
    value.generation === row.generation &&
    isJsonObjectValue(value.realm) &&
    only(value.realm, ["run", "id", "revision"]) &&
    word(value.realm.run) &&
    word(value.realm.id) &&
    count(value.realm.revision) &&
    value.realm.revision > 0
  );
}
function launchReply(row: JsonObject): boolean {
  return (
    word(row.launchKey) &&
    word(row.session) &&
    seatReference(row.seat) &&
    word(row.declaration) &&
    (row.group === undefined || word(row.group)) &&
    (row.scoped === undefined || row.scoped === true) &&
    scopedBinding(row) &&
    restoration(row.restore) &&
    typeof row.cwd === "string" &&
    typeof row.directory === "string" &&
    word(row.status) &&
    LAUNCH_STATES.includes(row.status) &&
    (row.status !== "ready" || binding(row)) &&
    (row.unstarted === undefined || (row.unstarted === true && row.status === "failed")) &&
    (row.episode === undefined || isSeatEpisodeId(row.episode)) &&
    (row.assignment === undefined || (isJsonObjectValue(row.assignment) && attempt(row.assignment)))
  );
}

const TURNS: readonly string[] = ["running", "idle", "unknown"];
/** What a launch ended to take its session: the launch that held it, and whether a reply ran in it then. */
interface ManagedTakeover extends JsonObject {
  readonly launchKey: string;
  /** Absent when the ended launch never had an episode. */
  readonly episode?: string;
  /** By the word of the ended launch's launcher. `unknown`: it could not tell, or could not be asked. */
  readonly turn: "running" | "idle" | "unknown";
}
/** What the answer to a launch says it ended to take its session, when it says so. */
function takenOver(value: JsonValue | undefined): boolean {
  return (
    value === undefined ||
    (isJsonObjectValue(value) &&
      word(value.launchKey) &&
      (value.episode === undefined || isSeatEpisodeId(value.episode)) &&
      word(value.turn) &&
      TURNS.includes(value.turn))
  );
}

export type { LaunchStatus, ManagedTakeover };
export { attempt, launchFields, launchPlaced, launchReply, takenOver, word };
