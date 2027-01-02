import { arrayField } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { explicitInput, opensAnswer, plannerEnd, UNASKED } from "./agy-terminal-end.policy.ts";
import { endLive } from "./agy-terminal-live.adapter.ts";
import type { TerminalOwner } from "./agy-terminal-owner.types.ts";

/*
 * Who AGY's next answer is for. AGY's transcript says what it read, in the order it read it, and each answer is
 * addressed by the step of what it answers. The address ends with that answer.
 */

function finishReply(
  connection: TerminalOwner,
  id: string,
  result: NonNullable<ReturnType<typeof plannerEnd>> & { readonly source: string },
  isIdle: boolean,
): void {
  connection.log(result.source);
  connection.observe({ kind: "terminal", id, status: "success", isIdle, result });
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
  const source = "native_transcript";
  const whole = plannerEnd(prior, parent);
  if (whole) {
    finishReply(connection, id, { ...whole, source }, false);
    return;
  }
  const result = { termination: "cancelled", source };
  endLive(connection);
  connection.observe({ kind: "terminal", id, status: "interrupted", isIdle: false, result });
}
/** The answer AGY is giving, by the step of what it answers, when it is giving one to somebody. */
function answering(
  connection: TerminalOwner,
  prior: readonly JsonRecord[],
): { readonly step: number; readonly id: string } | undefined {
  const step = prior.findLast(opensAnswer)?.step_index;
  if (typeof step !== "number") {
    return undefined;
  }
  const id = connection.outputIds.get(step);
  if (id === undefined) {
    return undefined;
  }
  return { step, id };
}
/** A turn nobody asked for. */
function beginUnasked(connection: TerminalOwner, step: number): void {
  connection.outputIds.set(step, UNASKED);
  connection.observe({ kind: "ownerRead", id: UNASKED, step });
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
  const parent = answering(connection, prior);
  if (parent === undefined) {
    beginUnasked(connection, step);
    return;
  }
  connection.outputIds.delete(parent.step);
  if (plannerEnd(prior, parent.step)) {
    endBefore(connection, parent.id, prior, parent.step);
    beginUnasked(connection, step);
    return;
  }
  connection.outputIds.set(step, parent.id);
}
/** The messages one input of AGY's is. While it plans, AGY records an input behind the command that says so. */
function messagesOf(
  connection: TerminalOwner,
  row: JsonRecord,
  { step, isJoined }: { readonly step: number; readonly isJoined: boolean },
): readonly string[] {
  const { keyboard } = connection;
  const { planned } = keyboard.ui.labels;
  const payload = explicitInput(row);
  if (payload === undefined) {
    return [];
  }
  const group = keyboard.pickup(payload, step, isJoined);
  if (group.length === 0 && payload.startsWith(planned)) {
    return keyboard.pickup(payload.slice(planned.length), step, isJoined);
  }
  return group;
}
function inputAddress(connection: TerminalOwner, rows: readonly JsonRecord[], row: JsonRecord): void {
  const step = row.step_index;
  if (row.type !== "USER_INPUT" || typeof step !== "number") {
    return;
  }
  const prior = rows.slice(0, connection.cursor);
  const before = prior.findLast((r) => r.type === "PLANNER_RESPONSE" || r.type === "USER_INPUT");
  const isSteer = before?.type === "PLANNER_RESPONSE" && arrayField(before, "tool_calls").length > 0;
  const parent = answering(connection, prior);
  if (parent !== undefined) {
    connection.outputIds.delete(parent.step);
  }
  if (parent !== undefined && !isSteer) {
    endBefore(connection, parent.id, prior, parent.step);
  }
  const isJoined = isSteer && parent !== undefined && parent.id !== UNASKED;
  const group = messagesOf(connection, row, { step, isJoined });
  const last = group.at(-1);
  const isOwned = parent !== undefined && (parent.id !== UNASKED || last === undefined);
  const isTakenUp = isOwned && isSteer;
  for (const id of group.filter((one) => isTakenUp || one !== last)) {
    connection.observe({ kind: "joined", id, step });
  }
  if (isTakenUp) {
    // What comes between two steps of an answer is taken up in that answer, which stays the one it was given to. One
    // that nobody asked for becomes the answer to what it takes up.
    connection.outputIds.set(step, parent.id);
  } else if (last === undefined) {
    beginUnasked(connection, step);
  } else {
    // AGY answers an input once. Messages it sent as one input share that reply, addressed to the last of them.
    connection.outputIds.set(step, last);
  }
}

export { finishReply, inputAddress, ownNews };
