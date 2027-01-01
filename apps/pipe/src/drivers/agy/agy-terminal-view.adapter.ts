import { desktopModelsOf } from "../../acp/acp-control-frames.policy.ts";
import { catalogRows } from "../../adapters/host-files/agy-terminal-catalog.adapter.ts";
import { required } from "../../stream/operation-value.policy.ts";
import { editor } from "./agy-editor.policy.ts";
import { footer, idle } from "./agy-picker.policy.ts";
import type { TerminalOwner } from "./agy-terminal-owner.types.ts";
import { paintTerminal } from "./agy-terminal-paint.adapter.ts";
import type { TerminalProfile } from "./agy-terminal-profile.policy.ts";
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
  projectFrame(connection, screen.frame());
}

function projectFrame(connection: TerminalOwner, frame: string): void {
  try {
    if (
      connection.opening !== undefined &&
      connection.opening !== "" &&
      !initialize(connection, frame, connection.opening)
    ) {
      return;
    }
    // Before AGY names its conversation there is no transcript to read, and a Stop can still be answered.
    stopNotice(connection, frame, readTranscript(connection, frame) ?? []);
    if ((connection.keyboard.busy() || connection.keyboard.has()) && !editor(frame, connection.keyboard.ui)) {
      connection.log(`unrecognized editor layout ${layout(frame, connection.keyboard.ui)}`);
    }
    connection.keyboard.redraw();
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
  connection.log("standard native Desktop owner ready");
  connection.observe({
    kind: "ready",
    id,
    models: desktopModelsOf(connection.roster, { prefix: connection.options.prefix }),
    servers: catalogRows(connection.profile, connection.tools.registered()).map((row) => ({
      name: required(row.name),
      status: required(row.status),
    })),
    ...(connection.options.launch.resume !== undefined &&
      connection.options.launch.resume !== "" && { conversation: connection.options.launch.resume }),
    model,
    cwd: process.cwd(),
    ...(connection.routes.omitted && { omitted: connection.routes.omitted }),
    hasQueuePromotion: connection.queueKey !== undefined,
  });
}

export { redrawTerminal };
