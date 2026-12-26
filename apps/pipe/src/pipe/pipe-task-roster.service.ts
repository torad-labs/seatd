import { isPlainRecord } from "./pipe-child-seats.policy.ts";
import { parsedObject } from "./pipe-start-model.policy.ts";

/*
 * Desktop replaces its entire task list with each background_tasks_changed. The program knows only
 * its own tasks, and the launcher only its child seats. Combine their snapshots at the output boundary,
 * in the order Desktop reads them. Never turn a missing row into evidence that a process exited.
 */
type Source = "program" | "seats";

type Snapshot = ReadonlyMap<Source, readonly unknown[]>;

interface TaskRoster {
  replaceProgram(): void;
  /** Undefined means write the original bytes, including the original framing. */
  mergedLine(source: Source, line: string): string | undefined;
}

function topLevelTaskFrame(line: string): Readonly<Record<string, unknown>> | undefined {
  if (!(line.includes('"background_tasks_changed"') || line.includes('"task_notification"'))) {
    return;
  }
  const frame = parsedObject(line);
  if (
    frame?.type === "system" &&
    frame.isSidechain !== true &&
    typeof frame.parent_tool_use_id !== "string"
  ) {
    return frame;
  }
}

function combined(
  snapshots: Snapshot,
  source: Source,
  frame: Readonly<Record<string, unknown>>,
): string | undefined {
  const program = snapshots.get("program") ?? [];
  const seats = snapshots.get("seats") ?? [];
  if ((source === "program" && seats.length === 0) || (source === "seats" && program.length === 0)) {
    return;
  }
  return JSON.stringify({ ...frame, tasks: [...program, ...seats] });
}

function createTaskRoster(): TaskRoster {
  const sessions = new Map<string, Map<Source, readonly unknown[]>>();
  function update(session: string, source: Source, tasks: readonly unknown[]): Snapshot {
    const snapshots = sessions.get(session) ?? new Map<Source, readonly unknown[]>();
    if (tasks.length > 0) {
      snapshots.set(source, tasks);
      sessions.set(session, snapshots);
    } else {
      snapshots.delete(source);
      if (snapshots.size === 0) {
        sessions.delete(session);
      }
    }
    return snapshots;
  }
  return {
    replaceProgram: (): void => {
      for (const session of sessions.keys()) {
        update(session, "program", []);
      }
    },
    mergedLine: (source: Source, line: string): string | undefined => {
      const frame = topLevelTaskFrame(line);
      if (typeof frame?.session_id !== "string") {
        return;
      }
      const session = frame.session_id;
      if (frame.subtype === "task_notification" && typeof frame.task_id === "string") {
        const previous = sessions.get(session)?.get(source) ?? [];
        update(
          session,
          source,
          previous.filter((row) => !isPlainRecord(row) || row.task_id !== frame.task_id),
        );
      } else if (frame.subtype === "background_tasks_changed" && Array.isArray(frame.tasks)) {
        return combined(update(session, source, frame.tasks), source, frame);
      }
    },
  };
}

export type { TaskRoster };
export { createTaskRoster, topLevelTaskFrame };
