import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import { parseTaskSignal, type TaskSignalRequest } from "@seatd/protocol/task-signals";

interface TaskSignalsCommand {
  readonly name: "taskSignals";
  readonly request: TaskSignalRequest;
}

// Map positional fields to the same closed schema as the socket. No unknown operand is ignored or echoed.
const FIELDS: ReadonlyMap<string, readonly string[]> = new Map([
  ["enable", ["episode_id", "role", "parent_task_id"]],
  ["disable", []],
  ["report", ["task_id", "kind", "result"]],
  ["events", ["task_id", "after"]],
]);

export type { TaskSignalsCommand };

export function buildTaskSignals(words: readonly string[]): Result<TaskSignalsCommand, string> {
  const [seat, action, ...values] = words;
  const fields = FIELDS.get(action ?? "");
  if (seat === undefined || action === undefined || fields === undefined || values.length > fields.length) {
    return err("use task-signals <seat> enable, report, events or disable");
  }
  const args: Record<string, string> = { seat, action };
  for (const [index, value] of values.entries()) {
    const key = fields[index];
    if (key !== undefined) {
      args[key] = value;
    }
  }
  const parsed = parseTaskSignal(args);
  if (!parsed.ok) {
    return err(parsed.error.reason);
  }
  return ok({ name: "taskSignals", request: parsed.value });
}
