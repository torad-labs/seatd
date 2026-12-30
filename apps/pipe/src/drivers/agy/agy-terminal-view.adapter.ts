import { desktopModelsOf } from "../../acp/acp-control-frames.policy.ts";
import { wireNames } from "../../stream/operation-keys.policy.ts";
import { required } from "../../stream/operation-value.policy.ts";
import { editor } from "./agy-editor.policy.ts";
import { footer, idle, localPickerMenu, pickerEditor, selection } from "./agy-picker.policy.ts";
import { ENTER } from "./agy-prompt.policy.ts";
import type { Address, TerminalOwner } from "./agy-terminal-owner.types.ts";
import { readTranscript } from "./agy-terminal-transcript.adapter.ts";

const DIAGNOSTIC_ROWS = 8;
const PICKER_MOVES = 16;
function hasTranscript(connection: TerminalOwner): boolean {
  return (
    connection.turn !== undefined || connection.transcriptWatch !== undefined || connection.keyboard.has()
  );
}
function redrawTerminal(connection: TerminalOwner): void {
  if (!connection.term || connection.isStopped) {
    return;
  }
  const frame = required(connection.screen).frame();
  try {
    if (
      connection.opening !== undefined &&
      connection.opening !== "" &&
      !initialize(connection, frame, connection.opening)
    ) {
      return;
    }
    if (connection.address) {
      pick(connection, frame, connection.address);
    }
    if (hasTranscript(connection)) {
      readTranscript(connection, frame);
    }
    if ((connection.keyboard.busy() || connection.keyboard.has()) && !editor(frame)) {
      connection.log(`unrecognized editor layout ${layout(frame)}`);
    }
    connection.keyboard.redraw();
    if (connection.presenting && connection.turn?.step !== undefined && editor(frame)) {
      connection.shown();
    }
    if (connection.isClosing) {
      connection.sendEof();
    }
  } catch (error: unknown) {
    if (!(error instanceof Error)) {
      throw error;
    }
    connection.log("unconfirmed terminal or transcript");
  }
}
function layout(frame: string): string {
  return frame.trimEnd().split("\n").slice(-DIAGNOSTIC_ROWS).map(symbolOf).join("");
}
function symbolOf(x: string): "Q" | "q" | "-" | "_" | ">" | "d" | "E" | "x" {
  if (x.startsWith("▸ ")) {
    if (x.endsWith(" (alt+m to send immediately)")) {
      return "Q";
    }
    return "q";
  }
  if (x.startsWith("─")) {
    return "-";
  }
  if (x === "") {
    return "_";
  }
  if (x === ">") {
    return ">";
  }
  if (x.startsWith("> ")) {
    return "d";
  }
  if (x.includes("edit queued messages")) {
    return "E";
  }
  return "x";
}
function waiting(connection: TerminalOwner, frame: string): void {
  const issue = [
    "bwrap:",
    "Permission denied",
    "Read-only file system",
    "Operation not permitted",
    "No such file",
    "not found",
    "workspace trust",
    "Sign in",
    "namespace",
    "failed to",
    "cannot mount",
  ].filter((key) => frame.toLowerCase().includes(key.toLowerCase()));
  let selectedProgress: string;
  if (issue.length > 0) {
    selectedProgress = `launcher ${issue.join(", ")}`;
  } else {
    selectedProgress = "waiting for native input prompt";
  }
  connection.log(selectedProgress);
}
function initialize(connection: TerminalOwner, frame: string, id: string): boolean {
  if (connection.hasPendingLists && !connection.isClosing) {
    return false;
  }
  if (!idle(frame)) {
    waiting(connection, frame);
    return false;
  }
  const f = required(footer(frame));
  const { model, effort } = connection.options;
  const scoped = connection.roster?.models.find((x) => {
    if (model !== undefined && model !== "") {
      return x.id === model || `${x.id}-${f.effort}` === model;
    }
    return x.label === f.name;
  });
  if (
    !scoped ||
    scoped.label !== f.name ||
    (effort !== undefined && effort !== "" && f.effort !== effort) ||
    (model !== undefined && model !== "" && model !== scoped.id && model !== `${scoped.id}-${f.effort}`)
  ) {
    connection.log("unverified terminal model");
    return false;
  }

  publishReady(connection, id, `${scoped.id}-${f.effort}`);
  return true;
}
function publishReady(connection: TerminalOwner, id: string, model: string): void {
  connection.opening = undefined;
  let selectedValue: "standard native Desktop owner ready" | "idle";
  if (connection.options.standard) {
    selectedValue = "standard native Desktop owner ready";
  } else {
    selectedValue = "idle";
  }
  connection.log(selectedValue);
  connection.observe({
    kind: "ready",
    id,
    ...(connection.options.standard && {
      models: desktopModelsOf(connection.roster, { prefix: connection.options.prefix }),
      servers: required(connection.catalog)
        .rows(connection.tools.registered(), (name) => connection.tools.catalogName(name))
        .map((row) => ({ name: required(row.name), status: required(row.status) })),
      permission: connection.options.launch.permissionMode,
    }),
    model,
    cwd: process.cwd(),
    ...(connection.routes.omitted && { omitted: connection.routes.omitted }),
    hasQueuePromotion: connection.queueKey !== undefined,
  });
}
function pick(connection: TerminalOwner, frame: string, address: Address): void {
  const { target, phase } = address;
  if (phase === "gesture") {
    if (!localPickerMenu(frame)) {
      return;
    }
    address.phase = "options";
    connection.put(ENTER);
    return;
  }
  if (phase === "options") {
    const key = selection(frame, target);
    const menu = frame.slice(frame.lastIndexOf("\nSwitch Model\n"));
    if (!(key !== undefined && key !== "") || menu === address.prior || address.moves >= PICKER_MOVES) {
      return;
    }
    address.prior = menu;
    address.moves += 1;
    if (key === ENTER) {
      address.phase = "commit";
    }
    connection.put(key);
    return;
  }
  const active = pickerEditor(frame);
  if (active?.name !== target.label || active.effort !== target.effort) {
    return;
  }
  // Observe the actual owner, not a preference file in a different mount.
  clearTimeout(address.deadline);
  connection.address = undefined;
  connection.observe({
    kind: "ack",
    id: address.id,
    facts: { [wireNames.selectedModel]: target.model, effort: target.effort, source: "native_picker" },
  });
}

export { redrawTerminal };
