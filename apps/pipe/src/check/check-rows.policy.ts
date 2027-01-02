import { arrayField, isJsonRecord, numberField, recordField, stringField } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import { firstSeen, seenAfter } from "./check-events.policy.ts";
import type { Observation, SentMessage } from "./check-timeline.types.ts";

/*
 * What became of work the agent runs in the background: the row Desktop is shown for it, from its start to its end; the
 * agent's own words on it after that; and whether the run's processes still hold the command.
 */

/** Work in the background, as Desktop is shown it. */
interface BackgroundTask {
  readonly id: string;
  readonly startedAt: number;
}

/** The end of work in the background, and when the agent spoke of it. */
interface WorkEnd {
  readonly at: number;
  readonly spokenAt: number | undefined;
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
    .flatMap(({ at, record }) => {
      const id = stringField(record, "task_id");
      if (id === undefined) {
        return [];
      }
      return [{ id, startedAt: at }];
    });
}

/** Every end Desktop was told of for the task. */
function endsOf(timeline: readonly Observation[], task: BackgroundTask): readonly Observation[] {
  return timeline.filter(
    ({ source, record }) =>
      source === "desktopOut" && isSystem(record, "task_notification") && record.task_id === task.id,
  );
}

/** The words an assistant line shows a person. */
function shownText(record: JsonRecord): string {
  return arrayField(recordField(record, "message"), "content")
    .filter(isJsonRecord)
    .map((block) => stringField(block, "text") ?? "")
    .join("");
}

/**
 * The end of the task as Desktop was first told of it, and when the agent itself, and no subagent of its, first spoke to
 * the person of it after. A change that waited for the work is made at that end, and only then is `later` answered:
 * words that hold what `later` asked for are its answer, and no word on the end.
 */
function workEnd(
  timeline: readonly Observation[],
  input: { readonly task: BackgroundTask; readonly later: SentMessage; readonly until: number },
): WorkEnd | undefined {
  const [end] = endsOf(timeline, input.task);
  if (end === undefined) {
    return undefined;
  }
  const isWordOnEnd = (record: JsonRecord): boolean => {
    const said = shownText(record);
    return said.trim() !== "" && !said.includes(input.later.reply);
  };
  const spoken = firstSeen(seenAfter(timeline, end), {
    source: "desktopOut",
    until: input.until,
    where: (record: JsonRecord): boolean =>
      record.type === "assistant" &&
      stringField(record, "parent_tool_use_id") === undefined &&
      isWordOnEnd(record),
  });
  return { at: end.at, spokenAt: spoken?.at };
}

/** The shell commands holding `text` that a subagent of the agent's ran in the window, as Desktop is shown them. */
function subagentCommands(
  timeline: readonly Observation[],
  input: { readonly after: number; readonly until: number; readonly text: string },
): ReadonlySet<string> {
  const calls = timeline
    .filter(
      ({ at, source, record }) =>
        source === "desktopOut" &&
        at >= input.after &&
        at <= input.until &&
        record.type === "assistant" &&
        stringField(record, "parent_tool_use_id") !== undefined,
    )
    .flatMap(({ record }) => arrayField(recordField(record, "message"), "content"))
    .filter(isJsonRecord)
    .filter((block) => block.type === "tool_use" && block.name === "Bash")
    .filter((block) => stringField(recordField(block, "input"), "command")?.includes(input.text) === true);
  return new Set(calls.map((block) => stringField(block, "id") ?? ""));
}

/** How many of the run's processes ran the command at the last look in `seen`. */
function lastRunning(seen: readonly Observation[]): number | undefined {
  return numberField(seen.findLast(({ source }) => source === "processes")?.record, "running");
}

/** When a look in `seen` first found no process of the run running the command. */
function goneAt(seen: readonly Observation[]): number | undefined {
  return firstSeen(seen, {
    source: "processes",
    where: (record: JsonRecord): boolean => record.running === 0,
  })?.at;
}

export type { BackgroundTask };
export { backgroundTasks, endsOf, goneAt, isSystem, lastRunning, shownText, subagentCommands, workEnd };
