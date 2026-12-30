import { arrayField, stringField } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { plannerEnd, type Stop } from "./agy-terminal-end.policy.ts";
import type { TerminalOwner } from "./agy-terminal-owner.types.ts";

const USER_REQUEST = /^<USER_REQUEST>\n(?<message>[\s\S]*?)\n<\/USER_REQUEST>(?:\n|$)/u;

// The Stop hook and transcript are independent transports. A natural
// Stop can arrive first. Keep only its reply address. The actual planner
// must still join the same USER_INPUT before it can produce a result.
function pendingPlanner(
  connection: TerminalOwner,
  rows: readonly JsonRecord[],
  stop: Stop | undefined,
  input?: { step: number; id: string },
): void {
  if (stop?.termination !== "natural") {
    return;
  }
  const end = stop.step;
  if (end === undefined) {
    // An unindexed Stop can address only the unique input it names.
    // Its immediately adjacent reply slot must be a final planner for
    // that very input. Never cross a step gap or a new USER_INPUT.
    if (input && stop.lastUserInput !== undefined && rows.at(-1)?.step_index === input.step) {
      connection.outputIds.set(input.step + 1, input.id);
    }
    return;
  }
  if (connection.outputIds.get(end) !== undefined || rows.some((row) => row.step_index === end)) {
    return;
  }
  if (input) {
    if (end > input.step && !plannerEnd(rows, input.step, undefined, true)) {
      connection.outputIds.set(end, input.id);
    }
    return;
  }
  // The native end index may precede even the USER_INPUT publication.
  // Never choose between multiple outstanding pastes. The later native
  // receipt rechecks the paste fingerprint and the reply address.
  const { inputIds } = connection.keyboard;
  if (inputIds.size !== 1) {
    return;
  }
  const [only] = inputIds;
  if (only?.[1].kind === "submit") {
    connection.outputIds.set(end, only[0]);
  }
}

function inputAddress(connection: TerminalOwner, rows: readonly JsonRecord[], row: JsonRecord): void {
  const step = row.step_index;
  if (
    row.type !== "USER_INPUT" ||
    row.source !== "USER_EXPLICIT" ||
    row.status !== "DONE" ||
    typeof step !== "number"
  ) {
    return;
  }
  const payload = USER_REQUEST.exec(stringField(row, "content") ?? "")?.[1];
  if (payload === undefined) {
    return;
  }
  const { action } = connection.keyboard;
  const group = connection.keyboard.pickup(payload, step);
  const [only] = group;
  if (only === undefined) {
    return;
  }
  // AGY's continuing tool planner addresses the original request.
  // Steering one message has exactly the same scope as steering several.
  const promoted = action?.kind === "promote" && action.isIssued && action.target === only;
  if ((promoted || group.length > 1) && continuation(connection, rows, step)) {
    return;
  }
  if (group.length === 1) {
    connection.outputIds.set(step, only);
    return;
  }
  // Pickup is certain for all members, but the single reply has no
  // unique Desktop recipient. Never silently drop it or pick the first.
  for (const id of group) {
    connection.observe({ kind: "unresolvedInput", id, stage: "reply" });
  }
}

function continuation(connection: TerminalOwner, rows: readonly JsonRecord[], step: number): boolean {
  const prior = rows.slice(0, connection.cursor);
  const planner = prior.findLast((r) => r.type === "PLANNER_RESPONSE" || r.type === "USER_INPUT");
  const parent = prior.findLast((r) => r.type === "USER_INPUT")?.step_index;
  if (
    planner?.type !== "PLANNER_RESPONSE" ||
    planner.source !== "MODEL" ||
    planner.status !== "DONE" ||
    arrayField(planner, "tool_calls").length === 0 ||
    typeof parent !== "number"
  ) {
    return false;
  }
  const id = connection.outputIds.get(parent);
  if (id === undefined) {
    return false;
  }
  connection.outputIds.delete(parent);
  connection.outputIds.set(step, id);
  return true;
}

export { inputAddress, pendingPlanner };
