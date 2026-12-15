import { REPLY_TIMEOUT_MS, WAIT_REPLY_SLACK_MS } from "@seatd/client/seatd-client";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import { parseTaskSignal, type TaskSignalRequest } from "@seatd/protocol/task-signals";
import { WAIT_ANSWER_GRACE_MS, WAIT_TIMEOUT_ARGUMENT } from "@seatd/protocol/waits";
import type { CommandTokens } from "./command-tokens.policy.ts";
import { parseDurationMs } from "./duration.policy.ts";

interface TaskSignalsCommand {
  readonly name: "taskSignals";
  readonly isJsonl: boolean;
  readonly request: TaskSignalRequest;
}

// Map positional fields to the same closed schema as the socket. No unknown operand is ignored or echoed.
const FIELDS: ReadonlyMap<string, readonly string[]> = new Map([
  ["enable", ["episode_id", "role", "parent_task_id"]],
  ["disable", []],
  ["report", ["task_id", "kind", "result"]],
  ["events", ["task_id", "after"]],
]);

// The CLI reads on its one connection, whose reply timer starts at the send. A read's deadline leaves that timer
// room for the daemon's grace and its turn, so a wait that ends comes back as an empty list, not a lost reply.
const LONGEST_WAIT_MS: number = REPLY_TIMEOUT_MS - WAIT_ANSWER_GRACE_MS - WAIT_REPLY_SLACK_MS;
const MS_PER_SECOND = 1000;

/** An events read waits past its cursor for `--timeout`, by default the longest the CLI can hear an answer to. */
function eventsTimeout(raw: string | undefined): Result<number, string> {
  if (raw === undefined) {
    return ok(LONGEST_WAIT_MS);
  }
  const timeoutMs = parseDurationMs(raw, "--timeout");
  if (timeoutMs.ok && timeoutMs.value > LONGEST_WAIT_MS) {
    return err(`--timeout must be at most ${LONGEST_WAIT_MS / MS_PER_SECOND}s`);
  }
  return timeoutMs;
}

function operandsOf(fields: readonly string[], values: readonly string[]): Record<string, string> {
  const args: Record<string, string> = {};
  for (const [index, value] of values.entries()) {
    const key = fields[index];
    if (key !== undefined) {
      args[key] = value;
    }
  }
  return args;
}

export type { TaskSignalsCommand };

export function buildTaskSignals(tokens: CommandTokens): Result<TaskSignalsCommand, string> {
  const [seat, action, ...values] = tokens.operands;
  const fields = FIELDS.get(action ?? "");
  if (seat === undefined || action === undefined || fields === undefined || values.length > fields.length) {
    return err("use task-signals <seat> enable, report, events or disable");
  }
  const args: Record<string, JsonValue> = { seat, action, ...operandsOf(fields, values) };
  if (tokens.switches.has("--extended")) {
    if (action !== "enable") {
      return err("--extended applies only to task-signals <seat> enable");
    }
    args.extended = true;
  }
  const isJsonl = tokens.switches.has("--jsonl");
  if (isJsonl && action !== "events") {
    return err("--jsonl applies only to task-signals <seat> events");
  }
  const timeout = tokens.values.get("--timeout");
  if (action === "events") {
    const timeoutMs = eventsTimeout(timeout);
    if (!timeoutMs.ok) {
      return timeoutMs;
    }
    args[WAIT_TIMEOUT_ARGUMENT] = timeoutMs.value;
  } else if (timeout !== undefined) {
    return err("--timeout applies only to task-signals <seat> events");
  }
  const parsed = parseTaskSignal(args);
  if (!parsed.ok) {
    return err(parsed.error.reason);
  }
  return ok({ name: "taskSignals", isJsonl, request: parsed.value });
}
