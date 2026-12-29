import { isJsonObjectValue } from "./field-readers.ts";
import { key, label, only } from "./fleet-fields.ts";
import type { JsonObject } from "./json-value.types.ts";
import { attempt, word } from "./managed-launch-fields.ts";
import { readPipeAction } from "./pipe-actions.ts";
import { isSeatEpisodeId } from "./seat-episode-id.ts";
import { isPositiveSafePid, isProcStart } from "./verb-seat-process-check.ts";

/* The fields of the managed requests that are no launch (`managed-pipes.ts`). */

const MAX_BUNDLE = 64;
function ids(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= MAX_BUNDLE &&
    value.every(key) &&
    new Set(value).size === value.length
  );
}
function action(row: JsonObject): boolean {
  const { task } = row;
  return (
    row.action !== undefined &&
    readPipeAction(row.action).ok &&
    (task === undefined || (isJsonObjectValue(task) && only(task, ["id", "attempt"]) && attempt(task)))
  );
}
function peerAuthority(row: JsonObject): boolean {
  return (
    only(row, ["op", "pid", "start", "numeric"]) &&
    (row.numeric === undefined || row.numeric === true) &&
    isPositiveSafePid(row.pid) &&
    isProcStart(row.start)
  );
}
/** Whether a `send` names the session it is for, gives an id of its own and the words, and nothing else. */
function message(row: JsonObject): boolean {
  return (
    only(row, ["op", "session", "id", "text"]) &&
    word(row.session) &&
    word(row.id) &&
    typeof row.text === "string"
  );
}
/** Whether an `assign` holds the work it gives and nothing else; its fence is the caller's to read. */
function assignment(row: JsonObject): boolean {
  return (
    only(row, ["op", "launchKey", "episode", "bundle", "id", "goal", "criteria"]) &&
    word(row.bundle) &&
    key(row.id) &&
    label(row.goal) &&
    label(row.criteria)
  );
}
const WORK = ["op", "id", "attempt", "episode"];
/** Whether a `cancel` or an `archive` names one attempt of one episode and nothing else. */
function finished(row: JsonObject): boolean {
  return only(row, WORK) && attempt(row) && isSeatEpisodeId(row.episode);
}
function report(row: JsonObject): boolean {
  return (
    only(row, [...WORK, "artifact"]) && attempt(row) && isSeatEpisodeId(row.episode) && label(row.artifact)
  );
}

export { action, assignment, finished, ids, message, peerAuthority, report };
