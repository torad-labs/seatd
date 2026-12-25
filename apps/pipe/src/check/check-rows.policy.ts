import { arrayField, isJsonRecord, numberField, recordField, stringField } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import { firstSeen } from "./check-events.policy.ts";
import type { Observation } from "./check-timeline.types.ts";

/*
 * What became of work the agent runs in the background: the row Desktop is shown for it, from its start to its end; the
 * agent's own words on it after that; and whether the run's processes still hold the command.
 */

/** Work in the background, as Desktop is shown it. */
interface BackgroundTask {
  readonly id: string;
}

/** How Desktop is told a task ended. */
interface TaskEnd {
  readonly at: number;
  readonly status: string;
}

function isSystem(record: JsonRecord, subtype: string): boolean {
  return record.type === "system" && record.subtype === subtype;
}

/** All the work Desktop was shown running in the background in the window. */
function backgroundTasks(
  timeline: readonly Observation[],
  window: { readonly after: number; readonly until: number },
): readonly BackgroundTask[] {
  return timeline
    .filter(
      ({ at, source, record }) =>
        source === "desktopOut" &&
        at >= window.after &&
        at <= window.until &&
        isSystem(record, "task_started") &&
        record.is_backgrounded === true,
    )
    .flatMap(({ record }) => {
      const id = stringField(record, "task_id");
      if (id === undefined) {
        return [];
      }
      return [{ id }];
    });
}

/** Every end Desktop was told of for the task. */
function endsOf(timeline: readonly Observation[], task: BackgroundTask): readonly TaskEnd[] {
  return timeline
    .filter(
      ({ source, record }) =>
        source === "desktopOut" && isSystem(record, "task_notification") && record.task_id === task.id,
    )
    .map(({ at, record }) => ({ at, status: stringField(record, "status") ?? "ended" }));
}

/** The words an assistant line shows a person. */
function shownText(record: JsonRecord): string {
  return arrayField(recordField(record, "message"), "content")
    .filter(isJsonRecord)
    .map((block) => stringField(block, "text") ?? "")
    .join("");
}

/** When the agent itself, and no subagent of its, first spoke to the person after Desktop was told the task ended. */
function broughtUpAt(timeline: readonly Observation[], task: BackgroundTask): number | undefined {
  const [end] = endsOf(timeline, task);
  if (end === undefined) {
    return undefined;
  }
  return firstSeen(timeline, {
    source: "desktopOut",
    after: end.at,
    where: (record: JsonRecord): boolean =>
      record.type === "assistant" &&
      stringField(record, "parent_tool_use_id") === undefined &&
      shownText(record).trim() !== "",
  })?.at;
}

/** How many of the run's processes ran the command when they were last looked at by `until`. */
function runningAt(timeline: readonly Observation[], until: number): number | undefined {
  const look = timeline.findLast((seen) => seen.source === "processes" && seen.at <= until);
  return numberField(look?.record, "running");
}

/** When a look from `after` on first found no process of the run running the command. */
function goneAt(timeline: readonly Observation[], after: number): number | undefined {
  return firstSeen(timeline, {
    source: "processes",
    after,
    where: (record: JsonRecord): boolean => record.running === 0,
  })?.at;
}

export type { BackgroundTask };
export { backgroundTasks, broughtUpAt, endsOf, goneAt, isSystem, runningAt, shownText };
