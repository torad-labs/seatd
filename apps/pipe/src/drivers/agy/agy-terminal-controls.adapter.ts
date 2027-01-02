import { canonicalJsonOf, stringField } from "../../acp/acp-json.policy.ts";
import type { TerminalCatalog } from "../../adapters/host-files/agy-terminal-catalog.adapter.ts";
import type { Command, Dispatch } from "../../stream/operation.types.ts";
import { required } from "../../stream/operation-value.policy.ts";
import { directHookListing } from "./agy-direct-actions.adapter.ts";
import { cancelledBy, permissionEdits } from "./agy-direct-approval.policy.ts";
import { observedReport } from "./agy-direct-report.service.ts";
import { editor } from "./agy-editor.policy.ts";
import { localPickerMenu, pickerEditor, pickFor, selection } from "./agy-picker.policy.ts";
import { fingerprint } from "./agy-prompt.policy.ts";
import type { TerminalOwner } from "./agy-terminal-owner.types.ts";

import { currentPermission } from "./agy-terminal-permission.adapter.ts";

const REPLY_BUDGET = 10_000;
const CLOSE_BUDGET = 15_000;
function inspectTerminal(connection: TerminalOwner, command: Command, frame: string): Dispatch | undefined {
  const { id } = command;
  if (command.kind === "invalid") {
    return "invalid";
  }
  if (command.kind === "status") {
    connection.observe({ kind: "status", id, facts: { connected: !required(connection.term).closed } });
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
    return connection.tools.replace(id, connection.observe, {
      names: command.names,
      external: command.external,
      errors: command.errors,
    });
  }
  if (command.kind === "boundary" && connection.catalog !== undefined) {
    return inspectMcpBoundary(connection, command, connection.catalog);
  }
}
function inspectMcpBoundary(
  connection: TerminalOwner,
  command: Extract<Command, { kind: "boundary" }>,
  catalog: TerminalCatalog,
): Dispatch | undefined {
  const { id } = command;
  if (command.intent === "mcp.status") {
    connection.observe({
      kind: "ack",
      id,
      facts: { mcpServers: catalog.statusRows(connection.tools.entries(), connection.profile) },
    });
    return "local";
  }
  if (command.intent === "mcp.enable") {
    const serverName = stringField(command.fields, "serverName")?.trim() ?? "";
    const { enabled: isEnabled } = command.fields;
    if (
      serverName.length === 0 ||
      typeof isEnabled !== "boolean" ||
      Object.keys(command.fields).some((key) => !["subtype", "serverName", "enabled"].includes(key))
    ) {
      return "invalid";
    }
    return connection.tools.toggle(id, connection.observe, { serverName, isEnabled });
  }
  if (command.intent === "mcp.reconnect") {
    const serverName = stringField(command.fields, "serverName")?.trim() ?? "";
    if (
      serverName.length === 0 ||
      Object.keys(command.fields).some((key) => !["subtype", "serverName"].includes(key))
    ) {
      return "invalid";
    }
    return connection.tools.reconnect(id, connection.observe, {
      serverName,
      clearCatalog: (key: string): void => catalog.clearServer(key),
    });
  }
}
function version(connection: TerminalOwner, id: string): "no_transport" | "requested" {
  if (!connection.queries.actions) {
    return "no_transport";
  }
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
  const view = editor(frame, [], connection.keyboard.ui);
  let active: { name: string; effort: string | undefined } | undefined;
  if (view) {
    active = { name: view.model, effort: view.effort };
  } else {
    active = pickerEditor(frame, connection.keyboard.ui);
  }
  const entry = active && connection.roster?.models.find((m) => m.label === active.name);
  if (
    !connection.address &&
    active?.effort !== undefined &&
    active.effort !== "" &&
    entry?.efforts.includes(active.effort)
  ) {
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

function requestModel(
  connection: TerminalOwner,
  command: Extract<Command, { kind: "selectModel" }>,
  frame: string,
): "unavailable" | "scope_mismatch" | "requested" {
  const { id } = command;
  const active = pickerEditor(frame, connection.keyboard.ui);
  if (connection.isClosing || connection.address || connection.keyboard.usesEditor() || !active) {
    return "unavailable";
  }
  const { effort } = active;
  if (
    command.model === undefined ||
    command.model === "" ||
    effort === undefined ||
    effort === "" ||
    !connection.roster
  ) {
    return "scope_mismatch";
  }
  const target = pickFor(command.model, connection.options.prefix, connection.roster, effort);
  if (!target) {
    return "scope_mismatch";
  }
  const deadline = setTimeout(() => expirePicker(connection, id), REPLY_BUDGET);
  connection.address = { id, target, phase: "gesture", prior: "", moves: 0, deadline };
  // Only a local TUI menu gesture. No Return accompanies this write.
  // pick() requires the live, matching native command completion first.
  connection.put(connection.keyboard.ui.keys.picker);
  return "requested";
}

// Transfer the existing wait. Once the editor changes, ordinary waits
// may resume even if a multi-feed repaint has not yet restored the footer.
function holdEditor(keyboard: TerminalOwner["keyboard"]): void {
  const { write } = keyboard;
  if (write?.stage !== "review") {
    keyboard.keyboardChanged();
    return;
  }
  const timer = write.wake;
  if (timer !== undefined) {
    if ("resolve" in timer) {
      return;
    }
    // Spacing still has to elapse. Retiring this writer also cancels its
    // timer if the repaint wait now occupies its slot.
    const cancel = (): void => clearTimeout(timer);
    void write.done.then(cancel, cancel);
  }
  write.wake = keyboard.screenChange ?? Promise.withResolvers<void>();
  keyboard.screenChange = undefined;
}

// Never submit an expired gesture or clear an unrelated draft.
function expirePicker(connection: TerminalOwner, id: string): void {
  const { address } = connection;
  if (address?.id !== id) {
    return;
  }
  clearTimeout(address.deadline);
  const frame = required(connection.screen).frame();
  const { ui } = connection.keyboard;
  connection.address = undefined;
  connection.log(`picker unconfirmed at ${address.phase}`);
  holdEditor(connection.keyboard);
  connection.problem(id, "uncertain");
  if (
    address.phase === "gesture" &&
    (editor(frame, [], ui)?.draft === ui.keys.picker || localPickerMenu(frame, ui))
  ) {
    connection.put(ui.keys.clear);
  } else if (address.phase === "options" && selection(frame, address.target, ui) !== undefined) {
    connection.put(ui.keys.cancel);
  }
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

export { answerTerminal, expirePicker, inspectTerminal, requestEnd, requestModel };
