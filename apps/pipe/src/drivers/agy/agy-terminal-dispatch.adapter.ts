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
import { nativeInputStep } from "./agy-terminal-transcript.adapter.ts";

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
  if (command.kind === "queueUpdate" || command.kind === "withdraw") {
    if (
      command.kind === "withdraw" &&
      command.task === undefined &&
      connection.routes.withdrawPrompt(command.target)
    ) {
      connection.observe({ kind: "withdrawal", id, target: command.target, disposition: "before_dispatch" });
      return "local";
    }
    if (connection.queueKey === undefined) {
      return "no_transport";
    }
    return connection.keyboard.control(command);
  }
  return "no_transport";
}
function interrupt(
  connection: TerminalOwner,
  command: Extract<Command, { kind: "interrupt" }>,
): "no_transport" | "transferring" | "uncertain" {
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
  let step: number | undefined;
  if (root !== undefined && root !== "") {
    step = nativeInputStep(connection.profile, root);
  }
  if (connection.routes.interrupt(id, root, omitted, step) === "transferring") {
    return "transferring";
  }
  const live = connection.keyboard.view();
  // Only the native "esc to cancel" surface has a foreground cancel key.
  if (root === undefined || root === "" || !live || live.draft || live.isIdle || live.rows.length > 0) {
    return "no_transport";
  }
  connection.put(connection.keyboard.ui.keys.cancel);
  connection.observe({ kind: "terminationSent", id });
  if (step === undefined) {
    return "uncertain";
  }
  connection.routes.stopReplies.set(id, { root, omitted, step });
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
    (!connection.options.standard &&
      connection.options.launch.resume !== undefined &&
      connection.options.launch.resume !== "") ||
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
