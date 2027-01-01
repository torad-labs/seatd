import { arrayField } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { explicitInput, opensAnswer, plannerEnd, UNASKED } from "./agy-terminal-end.policy.ts";
import { endLive } from "./agy-terminal-live.adapter.ts";
import type { TerminalOwner } from "./agy-terminal-owner.types.ts";
import { completeCover } from "./agy-terminal-receipt.service.ts";

/*
 * Who AGY's next answer is for. AGY's transcript says what it read, in the order it read it, and each answer is
 * addressed by the step of what it answers. The address ends with that answer.
 */

function finishReply(
  connection: TerminalOwner,
  id: string,
  result: NonNullable<ReturnType<typeof plannerEnd>>,
  isIdle: boolean,
): void {
  connection.log(result.source);
  connection.observe({ kind: "terminal", id, status: "success", isIdle, result });
}
function orderedRead(
  connection: TerminalOwner,
  rows: readonly JsonRecord[],
  fresh: readonly JsonRecord[],
): boolean {
  const inputs: string[] = [];
  const explicit = fresh.filter((record) => record.type === "USER_INPUT");
  if (explicit.length < 2) {
    return false;
  }
  const prior = rows
    .slice(0, connection.cursor)
    .findLast((record) => record.type === "USER_INPUT")?.step_index;
  let previous = -1;
  if (typeof prior === "number") {
    previous = prior;
  }
  for (const row of explicit) {
    const text = explicitInput(row);
    const step = row.step_index;
    if (text === undefined || typeof step !== "number" || !Number.isSafeInteger(step) || step <= previous) {
      return false;
    }
    if (row.content !== `<USER_REQUEST>\n${text}\n</USER_REQUEST>`) {
      return false;
    }
    previous = step;
    inputs.push(text);
  }
  return completeCover(connection.keyboard, inputs);
}
/**
 * AGY took an input while the answer to the one before it still had its address. That answer is over, whole or cut off,
 * as AGY's own send-now key leaves it, and only the transcript says so: AGY runs no Stop for it. Desktop hears that
 * before the new input.
 */
function endBefore(
  connection: TerminalOwner,
  id: string,
  prior: readonly JsonRecord[],
  parent: number,
): void {
  const whole = plannerEnd(prior, parent, undefined, true);
  if (whole) {
    finishReply(connection, id, whole, false);
    return;
  }
  const result = { termination: "cancelled", source: "native_transcript" };
  endLive(connection);
  connection.observe({ kind: "terminal", id, status: "interrupted", isIdle: false, result });
}
/**
 * AGY read news of its own: a command or an agent it left running told it something. It goes on with the answer it is
 * giving, if it is giving one. Otherwise what it says next is a turn nobody asked for.
 */
function ownNews(connection: TerminalOwner, rows: readonly JsonRecord[], row: JsonRecord): void {
  const step = row.step_index;
  if (row.type !== "SYSTEM_MESSAGE" || typeof step !== "number") {
    return;
  }
  const prior = rows.slice(0, connection.cursor);
  const parent = prior.findLast(opensAnswer)?.step_index;
  let id: string | undefined;
  if (typeof parent === "number") {
    id = connection.outputIds.get(parent);
    connection.outputIds.delete(parent);
    if (id !== undefined && plannerEnd(prior, parent, undefined, true)) {
      endBefore(connection, id, prior, parent);
      id = undefined;
    }
  }
  if (id === undefined) {
    connection.observe({ kind: "ownerRead", id: UNASKED, step });
  }
  connection.outputIds.set(step, id ?? UNASKED);
}
function inputAddress(
  connection: TerminalOwner,
  rows: readonly JsonRecord[],
  row: JsonRecord,
  hasCover: boolean,
): void {
  const step = row.step_index;
  const payload = explicitInput(row);
  if (typeof step !== "number" || payload === undefined) {
    return;
  }
  const prior = rows.slice(0, connection.cursor);
  const before = prior.findLast((r) => r.type === "PLANNER_RESPONSE" || r.type === "USER_INPUT");
  const parent = prior.findLast(opensAnswer)?.step_index;
  let id: string | undefined;
  if (typeof parent === "number") {
    id = connection.outputIds.get(parent);
  }
  const isSteer = before?.type === "PLANNER_RESPONSE" && arrayField(before, "tool_calls").length > 0;
  if (!isSteer && typeof parent === "number" && id !== undefined) {
    connection.outputIds.delete(parent);
    endBefore(connection, id, prior, parent);
  }
  let group = connection.keyboard.pickup(payload, step, hasCover);
  const { planned } = connection.keyboard.ui.labels;
  if (group.length === 0 && payload.startsWith(planned)) {
    // While it plans, AGY records an input behind the command that says so.
    group = connection.keyboard.pickup(payload.slice(planned.length), step);
  }
  if (isSteer && group.length > 1 && typeof parent === "number" && id !== undefined) {
    // A group that continues the parent's tool call is answered by the parent's reply.
    connection.outputIds.delete(parent);
    connection.outputIds.set(step, id);
    return;
  }
  const last = group.at(-1);
  if (last !== undefined) {
    // AGY answers an input once. Messages it sent as one input share that reply, addressed to the last of them.
    connection.outputIds.set(step, last);
  }
}

export { finishReply, inputAddress, orderedRead, ownNews };
