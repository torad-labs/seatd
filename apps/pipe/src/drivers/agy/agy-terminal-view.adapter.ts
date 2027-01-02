import { desktopModelsOf } from "../../acp/acp-control-frames.policy.ts";
import { wireNames } from "../../stream/operation-keys.policy.ts";
import { required } from "../../stream/operation-value.policy.ts";
import { editor } from "./agy-editor.policy.ts";
import { footer, idle, localPickerMenu, pickerEditor, selection } from "./agy-picker.policy.ts";
import type { Address, TerminalOwner } from "./agy-terminal-owner.types.ts";
import { paintTerminal } from "./agy-terminal-paint.adapter.ts";
import type { TerminalProfile } from "./agy-terminal-profile.policy.ts";
import { readTranscript } from "./agy-terminal-transcript.adapter.ts";

const DIAGNOSTIC_ROWS = 8;
const PICKER_MOVES = 16;
function redrawTerminal(connection: TerminalOwner, bytes?: Uint8Array): void {
  if (connection.isStopped || connection.screen === undefined) {
    return;
  }
  const { screen } = connection;
  const wasPicking = connection.address !== undefined;
  let changed = false;
  if (bytes !== undefined) {
    const paint = paintTerminal(connection, screen, bytes);
    if (paint === undefined) {
      return;
    }
    changed = paint;
  }
  if (!connection.term || screen.isSynchronizing) {
    return;
  }
  projectFrame(connection, screen.frame(), changed || wasPicking);
}

function projectFrame(connection: TerminalOwner, frame: string, hasEvidence: boolean): void {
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
    if (connection.currentOwner() !== undefined) {
      readTranscript(connection, frame);
    }
    if (
      (connection.keyboard.busy() || connection.keyboard.has()) &&
      !editor(frame, [], connection.keyboard.ui)
    ) {
      connection.log(`unrecognized editor layout ${layout(frame, connection.keyboard.ui)}`);
    }
    resumeKeyboard(connection, hasEvidence);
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
function resumeKeyboard(connection: TerminalOwner, hasEvidence: boolean): void {
  const { keyboard, address } = connection;
  if (!address && hasEvidence) {
    const { write } = keyboard;
    if (write?.wake !== undefined && "resolve" in write.wake) {
      write.wake.resolve();
      write.wake = undefined;
    }
  }
  if (!keyboard.waitingForEditor() || hasEvidence) {
    keyboard.redraw();
  }
}

function layout(frame: string, ui: TerminalProfile): string {
  return frame
    .trimEnd()
    .split("\n")
    .slice(-DIAGNOSTIC_ROWS)
    .map((line) => symbolOf(line, ui))
    .join("");
}
function symbolOf(x: string, ui: TerminalProfile): "q" | "-" | "_" | ">" | "d" | "E" | "x" {
  if (x.startsWith(ui.labels.pending)) {
    return "q";
  }
  if (ui.patterns.border.test(x)) {
    return "-";
  }
  if (x === "") {
    return "_";
  }
  if (x === ui.labels.prompt) {
    return ">";
  }
  if (x.startsWith(`${ui.labels.prompt} `)) {
    return "d";
  }
  if (x.includes(ui.labels.queued)) {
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
  if (!idle(frame, connection.keyboard.ui)) {
    waiting(connection, frame);
    return false;
  }
  const f = required(footer(frame, connection.keyboard.ui));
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
  const registered = connection.tools.registered();
  const nativeConversation = connection.currentOwner();
  connection.observe({
    kind: "ready",
    id,
    ...(connection.options.standard && {
      models: desktopModelsOf(connection.roster, { prefix: connection.options.prefix }),
      servers: required(connection.catalog)
        .rows(registered, (name) => connection.tools.catalogName(name))
        .map((row) => ({ name: required(row.name), status: required(row.status) })),
      hasAppliedMcp: registered.length > 0,
      ...(nativeConversation !== undefined &&
        nativeConversation !== "" && { conversation: nativeConversation }),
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
    if (!localPickerMenu(frame, connection.keyboard.ui)) {
      return;
    }
    address.phase = "options";
    connection.put(connection.keyboard.ui.keys.submit);
    return;
  }
  if (phase === "options") {
    const key = selection(frame, target, connection.keyboard.ui);
    const menu = frame.slice(frame.lastIndexOf(`\n${connection.keyboard.ui.labels.selector}\n`));
    if (!(key !== undefined && key !== "") || menu === address.prior || address.moves >= PICKER_MOVES) {
      return;
    }
    address.prior = menu;
    address.moves += 1;
    if (key === connection.keyboard.ui.keys.submit) {
      address.phase = "commit";
    }
    connection.put(key);
    return;
  }
  const active = pickerEditor(frame, connection.keyboard.ui);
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
