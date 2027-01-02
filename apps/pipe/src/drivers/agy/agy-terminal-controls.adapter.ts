import { catalogRows } from "../../adapters/host-files/agy-terminal-catalog.adapter.ts";
import type { Command, Dispatch } from "../../stream/operation.types.ts";
import { wireNames } from "../../stream/operation-keys.policy.ts";
import { required } from "../../stream/operation-value.policy.ts";
import { directHookListing } from "./agy-direct-actions.adapter.ts";
import { observedReport } from "./agy-direct-report.service.ts";
import { editor } from "./agy-editor.policy.ts";
import { pickerEditor, pickFor } from "./agy-picker.policy.ts";
import type { TerminalOwner } from "./agy-terminal-owner.types.ts";
import { answerQuestion } from "./agy-terminal-question.adapter.ts";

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
  if (command.kind === "boundary" && command.intent === "mcp.status" && connection.profile !== "") {
    const { profile, tools } = connection;
    const mcpServers = catalogRows(profile, tools.registered(), tools.off());
    connection.observe({ kind: "ack", id, facts: { mcpServers } });
    return "local";
  }
  return changeTools(connection, command);
}
function changeTools({ observe, tools }: TerminalOwner, command: Command): Dispatch | undefined {
  const { id } = command;
  switch (command.kind) {
    case "replaceTools":
      return tools.replace(id, command.servers, observe);
    case "reconnectTools":
      return tools.reconnect(id, command.server, observe);
    case "switchTools":
      return tools.switch(id, command.server, command.isOn, observe);
    default:
      return undefined;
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

function answerTerminal(
  connection: TerminalOwner,
  command: Extract<Command, { kind: "decision" | "cancel" | "hostReply" }>,
  frame: string,
): Dispatch {
  const answer = connection.tools.answer(command) ?? connection.routes.answer(command);
  if (answer === "answered") {
    return answer;
  }
  return answerQuestion(connection, command, frame);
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

/** Desktop ends the session. AGY takes its own key for it at its free editor, with what it runs in the background. */
function requestEnd(connection: TerminalOwner, command: Extract<Command, { kind: "close" }>): "local" {
  connection.isClosing = true;
  connection.observe({ kind: "ack", id: command.id, facts: { requested: true } });
  connection.reread();
  connection.sendEof();
  return "local";
}

export { answerTerminal, inspectTerminal, requestEnd, requestModel };
