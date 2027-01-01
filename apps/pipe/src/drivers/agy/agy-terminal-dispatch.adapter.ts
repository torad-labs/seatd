import type { Command, Dispatch } from "../../stream/operation.types.ts";
import { wireNames } from "../../stream/operation-keys.policy.ts";

import { limits } from "./agy-operation-limits.policy.ts";
import {
  answerTerminal,
  inspectTerminal,
  requestEnd,
  requestModel,
} from "./agy-terminal-controls.adapter.ts";
import { openTerminal } from "./agy-terminal-launch.adapter.ts";
import type { TerminalOwner } from "./agy-terminal-owner.types.ts";

function dispatchTerminal(connection: TerminalOwner, command: Command): Dispatch {
  if (command.kind === "open") {
    return begin(connection, command);
  }
  if (!connection.term || connection.screen === undefined || connection.isStopped) {
    return "unavailable";
  }
  const frame = connection.screen.frame();
  if (command.kind === "decision" || command.kind === "cancel" || command.kind === "hostReply") {
    return answerTerminal(connection, command, frame);
  }
  if (command.kind === "selectModel") {
    return requestModel(connection, command, frame);
  }
  if (command.kind === "close") {
    return requestEnd(connection, command);
  }
  if (command.kind === "submit" || command.kind === "steer" || command.kind === "defer") {
    return connection.sendInput(command);
  }
  const reply = inspectTerminal(connection, command, frame);
  if (reply) {
    return reply;
  }
  return control(connection, command);
}
function control(connection: TerminalOwner, command: Command): Dispatch {
  const { id } = command;
  if (command.kind === "interrupt") {
    return interrupt(connection, command);
  }
  if (command.kind === "boundary") {
    return limits[command.intent];
  }
  if (command.kind === "waiting") {
    connection.observe({
      kind: "ack",
      id,
      facts: { [wireNames.seatdSource]: "seatd", [wireNames.noticeOnly]: true },
    });
    return "local";
  }
  if (command.kind === "queueUpdate") {
    if (connection.queueKey === undefined) {
      return "no_transport";
    }
    return connection.keyboard.control(command);
  }
  if (command.kind === "withdraw") {
    // AGY has no key that takes one queued message back. It keeps the message and sends it: say so.
    connection.observe({ kind: "withdrawal", id, target: command.target, disposition: "kept_queued" });
    return "local";
  }
  return "no_transport";
}
function interrupt(
  connection: TerminalOwner,
  command: Extract<Command, { kind: "interrupt" }>,
): "no_transport" | "transferring" {
  const { id } = command;
  // AGY's cancel key acts on the foreground. Never widen an explicitly
  // addressed UUID into an unscoped interrupt.
  if (command.target !== undefined) {
    return "no_transport";
  }
  const omitted: string[] = [];
  if (command.shouldCancelQueued === true) {
    omitted.push("cancel_queued");
  }
  if (command.shouldCancelLoopWakeups === true) {
    omitted.push("cancel_loop_wakeups");
  }
  const root = connection.currentOwner();
  if (connection.routes.interrupt(id, root, omitted) === "transferring") {
    return "transferring";
  }
  const live = connection.keyboard.view();
  // Only the native "esc to cancel" surface has a foreground cancel key. While AGY
  // holds messages queued, its footer offers them instead and the key puts them back in the editor.
  if (root === undefined || root === "" || !live || live.draft || live.isIdle || live.isQueued) {
    return "no_transport";
  }
  connection.put(connection.keyboard.ui.keys.cancel);
  connection.routes.stopReplies.set(id, { root, omitted, step: undefined });
  connection.observe({ kind: "terminationSent", id });
  return "transferring";
}
function begin(
  connection: TerminalOwner,
  command: Extract<Command, { kind: "open" }>,
): "busy" | "scope_mismatch" | "requested" {
  const { id } = command;
  if ((connection.opening !== undefined && connection.opening !== "") || connection.term) {
    return "busy";
  }
  if (
    (command.effort !== undefined && command.effort !== "" && command.effort !== connection.options.effort) ||
    (command.model !== undefined &&
      command.model !== "" &&
      ![connection.options.model, connection.options.launch.model].includes(command.model))
  ) {
    return "scope_mismatch";
  }
  connection.opening = id;
  openTerminal(connection, command).catch((error: unknown) => {
    if (!(error instanceof Error)) {
      connection.log("unexpected startup failure");
    }
    connection.log("startup failed");
    connection.finish();
  });
  return "requested";
}

export { dispatchTerminal };
