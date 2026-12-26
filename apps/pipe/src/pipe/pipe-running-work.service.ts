import { isPlainRecord } from "./pipe-child-seats.policy.ts";
import { topLevelTaskFrame } from "./pipe-task-roster.service.ts";

/*
 * What the running program goes on running beside its turns, as it lists it to Desktop itself: its background commands
 * and subagents, which end with it (`pipe-switch-consent.service.ts`). The launcher knows of no other work, so a
 * program that lists none is taken to run none. A replaced program's output may still drain after its replacement
 * started, and what it lists there is nobody's work.
 */

const WORDS_LIMIT = 120;

interface RunningWork {
  /** Reads a line of the program's output, and says whether what runs changed. */
  note(line: string): boolean;
  /** Each running task by its id, as the person is told it. */
  now(): ReadonlyMap<string, string>;
  /** The program has been replaced, and what it ran ended with it. */
  end(): void;
  /** A program's own output begins. */
  restart(): void;
}

function wordsOf(task: Readonly<Record<string, unknown>>): string {
  let words = "";
  if (typeof task.description === "string") {
    words = task.description.replace(/\s+/gu, " ").trim();
  }
  if (words.length > WORDS_LIMIT) {
    words = `${words.slice(0, WORDS_LIMIT)}…`;
  }
  if (task.task_type !== "local_agent") {
    return words || "a background command";
  }
  if (words === "") {
    return "a subagent";
  }
  return `a subagent (${words})`;
}

function createRunningWork(): RunningWork {
  let running = new Map<string, string>();
  /** The replacements whose own output has not begun: until it has, the lines read are a replaced program's. */
  let owedStarts = 0;
  return {
    note: (line: string): boolean => {
      const frame = topLevelTaskFrame(line);
      if (owedStarts > 0 || frame === undefined) {
        return false;
      }
      if (frame.subtype === "task_notification" && typeof frame.task_id === "string") {
        return running.delete(frame.task_id);
      }
      if (frame.subtype !== "background_tasks_changed" || !Array.isArray(frame.tasks)) {
        return false;
      }
      running = new Map();
      for (const task of frame.tasks) {
        if (isPlainRecord(task) && typeof task.task_id === "string") {
          running.set(task.task_id, wordsOf(task));
        }
      }
      return true;
    },
    now: (): ReadonlyMap<string, string> => running,
    end: (): void => {
      running = new Map();
      owedStarts += 1;
    },
    restart: (): void => {
      running = new Map();
      owedStarts = Math.max(owedStarts - 1, 0);
    },
  };
}

export type { RunningWork };
export { createRunningWork };
