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
import { requestFolder, requestMode } from "./agy-terminal-line.adapter.ts";
import type { TerminalOwner } from "./agy-terminal-owner.types.ts";

function dispatchTerminal(connection: TerminalOwner, command: Command): Dispatch {
  if (command.kind === "open") {
    return begin(connection, command);
  }
  if (command.kind === "invalid") {
    return "invalid";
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
  if (command.kind === "surface") {
    // What a window of Desktop asks of the program it shows. AGY draws nothing there.
    connection.observe({ kind: "surface", id, act: command.act });
    return "local";
  }
  if (command.kind === "selectMode") {
    return requestMode(connection, command);
  }
  if (command.kind === "addFolder") {
    return requestFolder(connection, command);
  }
  return queueControl(connection, command);
}
function queueControl(connection: TerminalOwner, command: Command): Dispatch {
  if (command.kind === "withdraw") {
    return connection.keyboard.control(command);
  }
  if (
    connection.queueKey !== undefined &&
    (command.kind === "queueUpdate" || command.kind === "promoteByInterrupt")
  ) {
    return connection.keyboard.control(command);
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
  const omitted = [...(command.omitted ?? [])];
  if (command.shouldCancelLoopWakeups === true) {
    omitted.push("cancel_loop_wakeups");
  }
  if (connection.routes.interrupt(id, connection.currentOwner(), omitted) === "transferring") {
    return "transferring";
  }
  const live = connection.keyboard.view();
  // AGY's cancel key acts while it answers, with or without messages queued behind the answer: those it puts
  // back in its own editor, which is how it cancels them. A draft or an idle editor has nothing for the key to stop.
  if (!live || live.draft || live.isIdle) {
    return "no_transport";
  }
  connection.put(connection.keyboard.ui.keys.cancel);
  // Addressed to the terminal, before AGY names its conversation too. AGY's screen answers it.
  connection.routes.stopReplies.set(id, { root: "", omitted, step: undefined });
  connection.observe({ kind: "terminationSent", id });
  return "transferring";
}
function begin(connection: TerminalOwner, command: Extract<Command, { kind: "open" }>): "busy" | "requested" {
  const { id } = command;
  if ((connection.opening !== undefined && connection.opening !== "") || connection.term) {
    return "busy";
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
