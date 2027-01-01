import { canonicalJsonOf } from "../../acp/acp-json.policy.ts";
import { catalogRows } from "../../adapters/host-files/agy-terminal-catalog.adapter.ts";
import type { Command, Dispatch } from "../../stream/operation.types.ts";
import { wireNames } from "../../stream/operation-keys.policy.ts";
import { required } from "../../stream/operation-value.policy.ts";
import { directHookListing } from "./agy-direct-actions.adapter.ts";
import { cancelledBy, permissionEdits } from "./agy-direct-approval.policy.ts";
import { observedReport } from "./agy-direct-report.service.ts";
import { editor } from "./agy-editor.policy.ts";
import { pickerEditor, pickFor } from "./agy-picker.policy.ts";
import { fingerprint } from "./agy-prompt.policy.ts";
import type { TerminalOwner } from "./agy-terminal-owner.types.ts";

import { currentPermission } from "./agy-terminal-permission.adapter.ts";

const CLOSE_BUDGET = 15_000;
function inspectTerminal(connection: TerminalOwner, command: Command, frame: string): Dispatch | undefined {
  const { id } = command;
  if (command.kind === "status") {
    connection.observe({ kind: "status", id, facts: { connected: !required(connection.term).isClosed } });
    return "local";
  }
  if (command.kind === "hooks") {
    connection.observe(directHookListing(id));
    return "local";
  }

  if (command.kind === "version") {
    return version(connection, id);
  }
  if (command.kind === "settings") {
    return settings(connection, command, frame);
  }
  if (
    command.kind === "stopTask" ||
    command.kind === "taskOutput" ||
    command.kind === "usage" ||
    command.kind === "context"
  ) {
    return connection.queries.inspect(command, connection.routes);
  }
  if (command.kind === "replaceTools") {
    return connection.tools.replace(id, command.names, connection.observe);
  }
  if (command.kind === "boundary" && command.intent === "mcp.status" && connection.profile !== "") {
    connection.observe({
      kind: "ack",
      id,
      facts: { mcpServers: catalogRows(connection.profile, connection.tools.registered()) },
    });
    return "local";
  }
}
function version(connection: TerminalOwner, id: string): "requested" {
  void connection.queries.actions.version(id).then(
    (event) => {
      if (!connection.isStopped) {
        connection.observe(event);
      }
    },
    (error: unknown) => {
      if (error instanceof Error) {
        connection.log("version unavailable");
      }
      if (!connection.isStopped) {
        connection.problem(id, "io_error");
      }
    },
  );
  return "requested";
}

function settings(
  connection: TerminalOwner,
  command: Extract<Command, { kind: "settings" | "status" | "context" | "usage" }>,
  frame: string,
): "local" {
  const { id } = command;
  // A completed planner names the model of that reply. Only the owner
  // display can name a more recent selection before the next prompt.
  const view = editor(frame, connection.keyboard.ui);
  let active: { name: string; effort: string | undefined } | undefined;
  if (view) {
    active = { name: view.model, effort: view.effort };
  } else {
    active = pickerEditor(frame, connection.keyboard.ui);
  }
  const entry = active && connection.roster?.models.find((m) => m.label === active.name);
  if (active?.effort !== undefined && active.effort !== "" && entry?.efforts.includes(active.effort)) {
    connection.observe(observedReport(command, `${entry.id}-${active.effort}`, ""));
    return "local";
  }
  // Do not project stale transcript settings during a menu or redraw.
  connection.observe({
    kind: "settings",
    id,
    facts: { effective: {}, sources: [], errors: ["Current native selection is not visible"] },
  });
  return "local";
}

function wrongCall(command: Extract<Command, { kind: "decision" | "cancel" }>): boolean {
  return command.kind === "decision" && (command.call ?? "") !== "" && command.call !== command.id;
}
function answerTerminal(
  connection: TerminalOwner,
  command: Extract<Command, { kind: "decision" | "cancel" | "hostReply" }>,
  frame: string,
): Dispatch {
  const { id } = command;
  const answer = connection.tools.answer(command) ?? connection.routes.answer(command);
  if (answer === "answered" || command.kind === "hostReply") {
    return answer;
  }
  const choice = connection.permission;
  if (!choice?.reply || choice.reply.id !== id || wrongCall(command)) {
    return "expired";
  }
  if (currentPermission(connection, frame) !== choice.lineHash) {
    connection.permission = undefined;
    return "expired";
  }
  permissionEdits(command, connection.observe);
  if (
    command.kind === "decision" &&
    command.verdict === "answer" &&
    (!command.answer || fingerprint(canonicalJsonOf(command.answer)) !== choice.reply.inputHash)
  ) {
    connection.observe({ kind: "callbackIssue", id, reason: "updatedInput" });
    // Do not approve the original command when the person authorized an edit.
    choice.reply = undefined;
    connection.put(connection.keyboard.ui.keys.cancel);
    return "scope_mismatch";
  }
  choice.reply = undefined;
  if (command.kind === "cancel") {
    connection.observe({ kind: "callbackIssue", id, reason: cancelledBy(command) });
  }
  if (
    command.kind === "decision" &&
    (command.verdict === "allow" || (command.verdict === "answer" && command.answer !== undefined))
  ) {
    connection.put(connection.keyboard.ui.keys.submit);
  } else {
    connection.put(connection.keyboard.ui.keys.cancel);
  }
  return "answered";
}

/**
 * A model change is AGY's own command, typed whole on one line: the name AGY lists for that model, at the effort its
 * footer shows now or the nearest that model has. AGY takes it at once, during an answer too, and draws the model it is on. Nothing of the request
 * is kept here. What Desktop is told is that the line was typed; the model AGY is on is what its screen shows.
 */
function requestModel(
  connection: TerminalOwner,
  command: Extract<Command, { kind: "selectModel" }>,
  frame: string,
): "unavailable" | "scope_mismatch" | "local" {
  const { id } = command;
  const { ui } = connection.keyboard;
  const active = pickerEditor(frame, ui);
  if (connection.isClosing || connection.keyboard.usesEditor() || !active) {
    return "unavailable";
  }
  const { roster, options } = connection;
  const effort = command.effort ?? active.effort;
  const { model = active.name } = command;
  const isNothingAsked = command.model === undefined && command.effort === undefined;
  if (isNothingAsked || effort === undefined || roster === undefined) {
    return "scope_mismatch";
  }
  const target = pickFor(model, options.prefix, roster, effort);
  if (target === undefined) {
    return "scope_mismatch";
  }
  const name = target.model;
  connection.keyboard.typeLine(`${ui.keys.picker} ${name}`);
  connection.observe({
    kind: "ack",
    id,
    facts: { [wireNames.requestedModel]: name, source: "native_command" },
  });
  return "local";
}

function requestEnd(
  connection: TerminalOwner,
  command: Extract<Command, { kind: "close" }>,
): "uncertain" | "requested" {
  const { id } = command;
  if (connection.endRequest || connection.isExiting) {
    return "uncertain";
  }
  // Explicit session close targets the owner’s editor. A lost connection
  // has no such authority over background work (see sendEof).
  const timer = setTimeout(() => {
    if (connection.endRequest?.id === id) {
      connection.endRequest = undefined;
      connection.isClosing = connection.isDisconnected;
      connection.problem(id, "unavailable");
    }
  }, CLOSE_BUDGET);
  connection.endRequest = { id, timer };
  connection.isClosing = true;
  connection.sendEof();
  return "requested";
}

export { answerTerminal, inspectTerminal, requestEnd, requestModel };
