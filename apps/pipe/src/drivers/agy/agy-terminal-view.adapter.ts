import { editor } from "./agy-editor.policy.ts";
import { modeShown } from "./agy-modes.policy.ts";
import { idle } from "./agy-picker.policy.ts";
import { endRefused } from "./agy-terminal-cards.adapter.ts";
import { answerLocal, closeQuota } from "./agy-terminal-local.adapter.ts";
import type { TerminalOwner } from "./agy-terminal-owner.types.ts";
import { paintTerminal } from "./agy-terminal-paint.adapter.ts";
import type { TerminalProfile } from "./agy-terminal-profile.policy.ts";
import { relayQuestion } from "./agy-terminal-question.adapter.ts";
import { publishReady } from "./agy-terminal-ready.adapter.ts";
import { stopNotice } from "./agy-terminal-stop.adapter.ts";
import { readTranscript } from "./agy-terminal-transcript.adapter.ts";

const DIAGNOSTIC_ROWS = 8;
function redrawTerminal(connection: TerminalOwner, bytes?: Uint8Array): void {
  if (connection.isStopped || connection.screen === undefined) {
    return;
  }
  const { screen } = connection;
  if (bytes !== undefined && !paintTerminal(connection, screen, bytes)) {
    return;
  }
  if (!connection.term || screen.isSynchronizing) {
    return;
  }
  projectFrame(connection, screen.frame(), true);
}
/** AGY wrote in its record, or is to be read again. What it drew last is as it was, and frees no writer. */
function rereadTerminal(connection: TerminalOwner): void {
  const { screen, term } = connection;
  if (!connection.isStopped && term && screen !== undefined && !screen.isSynchronizing) {
    projectFrame(connection, screen.frame(), false);
  }
}
/** The mode AGY shows, when it is another than the one Desktop was last told. */
function tellMode(connection: TerminalOwner): void {
  const { keyboard } = connection;
  const view = keyboard.view();
  // AGY draws no mode as it says goodbye, which is not the mode the chat is in.
  if (view === undefined || keyboard.busy() || connection.isClosing) {
    return;
  }
  const mode = modeShown(keyboard.ui, view);
  if (mode !== connection.mode) {
    connection.mode = mode;
    connection.observe({ kind: "mode", id: connection.routes.uuid(), mode });
  }
}

function projectFrame(connection: TerminalOwner, frame: string, isDrawn: boolean): void {
  try {
    if (
      connection.opening !== undefined &&
      connection.opening !== "" &&
      !initialize(connection, frame, connection.opening)
    ) {
      return;
    }
    // Before AGY names its conversation there is no transcript to read, and a Stop can still be answered.
    stopNotice(connection, frame, readTranscript(connection) ?? []);
    relayQuestion(connection, frame);
    endRefused(connection);
    if ((connection.keyboard.busy() || connection.keyboard.has()) && !editor(frame, connection.keyboard.ui)) {
      connection.log(`unrecognized editor layout ${layout(frame, connection.keyboard.ui)}`);
    }
    if (!closeQuota(connection, frame)) {
      answerLocal(connection, frame);
    }
    tellMode(connection);
    if (isDrawn) {
      connection.keyboard.redraw();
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
function layout(frame: string, ui: TerminalProfile): string {
  return frame
    .trimEnd()
    .split("\n")
    .slice(-DIAGNOSTIC_ROWS)
    .map((line) => symbolOf(line, ui))
    .join("");
}
function symbolOf(x: string, ui: TerminalProfile): "-" | "_" | ">" | "d" | "E" | "x" {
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
    "Permission denied",
    "Read-only file system",
    "Operation not permitted",
    "No such file",
    "not found",
    "workspace trust",
    "Sign in",
    "failed to",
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
  publishReady(connection, id);
  return true;
}

export { redrawTerminal, rereadTerminal };
