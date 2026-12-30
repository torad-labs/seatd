import type { Command, Dispatch, PromptReview } from "../../stream/operation.types.ts";
import { wireNames } from "../../stream/operation-keys.policy.ts";
import { required } from "../../stream/operation-value.policy.ts";
import { editor } from "./agy-editor.policy.ts";
import { limits } from "./agy-operation-limits.policy.ts";
import { idle } from "./agy-picker.policy.ts";
import { fingerprint } from "./agy-prompt.policy.ts";
import {
  answerTerminal,
  inspectTerminal,
  requestEnd,
  requestModel,
} from "./agy-terminal-controls.adapter.ts";
import { openTerminal } from "./agy-terminal-launch.adapter.ts";
import type { TerminalOwner } from "./agy-terminal-owner.types.ts";
import { acceptable, safePaste } from "./agy-terminal-text.policy.ts";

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
  const reply = inspectTerminal(connection, command, frame);
  if (reply) {
    return reply;
  }
  if (command.kind === "selectModel") {
    return requestModel(connection, command, frame);
  }
  if (command.kind === "close") {
    return requestEnd(connection, command);
  }
  if (command.kind === "submit" || command.kind === "steer" || command.kind === "defer") {
    return input(connection, command, frame);
  }
  return control(connection, command);
}
function control(connection: TerminalOwner, command: Command): Dispatch {
  const { id } = command;
  if (command.kind === "interrupt") {
    if (!connection.turn || (command.target !== undefined && command.target !== connection.turn.id)) {
      return "expired";
    }
    const omitted: string[] = [];
    if (command.shouldCancelQueued === true) {
      omitted.push("cancel_queued");
    }
    if (command.shouldCancelLoopWakeups === true) {
      omitted.push("cancel_loop_wakeups");
    }
    return connection.routes.interrupt(id, connection.currentOwner(), omitted);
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
    if (connection.queueKey === undefined) {
      return "no_transport";
    }
    return connection.keyboard.control(command);
  }
  return "no_transport";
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

type Input = Extract<Command, { kind: "submit" | "steer" | "defer" }>;
function input(connection: TerminalOwner, command: Input, frame: string): Dispatch {
  const { id } = command;
  if (command.kind === "defer" && command.priority !== "next") {
    return "scope_mismatch";
  }

  if (
    connection.turn ||
    connection.keyboard.has() ||
    editor(frame, [], connection.keyboard.ui)?.isIdle === false
  ) {
    return submitPending(connection, command);
  }
  if (connection.address || connection.isClosing || !idle(frame, connection.keyboard.ui)) {
    return "unavailable";
  }
  const text = command.parts.join("");
  if (!safePaste(text)) {
    return "scope_mismatch";
  }
  return presentRoot(connection, id, text);
}
function submitPending(connection: TerminalOwner, command: Input): Dispatch {
  const { id } = command;
  if (connection.turn?.id === id || connection.keyboard.has(id)) {
    return "transferring";
  }
  if (!connection.queueKey) {
    return "no_transport";
  }
  let accepts: (text: string) => boolean;
  if (command.origin) {
    accepts = safePaste;
  } else {
    accepts = acceptable;
  }
  if (!accepts(command.parts.join(""))) {
    return "scope_mismatch";
  }
  return connection.keyboard.submit(
    command,
    connection.routes.reviewPrompt(command.parts.join(""), () => connection.isStopped),
    connection.queueKey === "send-immediately",
  );
}

function presentRoot(connection: TerminalOwner, id: string, text: string): "transferring" {
  const root = { id, fingerprint: fingerprint(text) };
  connection.turn = root;
  connection.presenting = Promise.withResolvers<void>();
  const present = (outcome: PromptReview | "io_error"): void => {
    if (connection.isStopped || connection.turn !== root) {
      return;
    }
    let verdict = outcome;
    if (connection.isDisconnected) {
      verdict = "review_disconnected";
    }
    if (
      verdict === "approved" &&
      (connection.address ||
        !idle(required(connection.screen).frame(), connection.keyboard.ui) ||
        !connection.keyboard.rootReady())
    ) {
      connection.keyboard.waitForChange().then(() => present("approved"), failed);
      return;
    }
    if (verdict !== "approved") {
      connection.turn = undefined;
      connection.shown();
      connection.observe({ kind: "unavailable", id, isInput: true, reason: verdict });
      return;
    }
    connection.keyboard.rootSent();
    connection.put(`\x1b[200~${text}\x1b[201~${connection.keyboard.ui.keys.submit}`);
  };
  const failed = (error: unknown): void => {
    if (error instanceof Error) {
      connection.log("keyboard handoff failed");
    }
    present("io_error");
  };
  const review = connection.routes.reviewPrompt(text, () => connection.isStopped);
  if (review === undefined) {
    present("approved");
  } else {
    review.then(present, failed);
  }
  return "transferring";
}

export { dispatchTerminal };
