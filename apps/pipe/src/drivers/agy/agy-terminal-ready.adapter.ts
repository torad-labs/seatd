import { desktopModelsOf } from "../../acp/acp-control-frames.policy.ts";
import { catalogRows } from "../../adapters/host-files/agy-terminal-catalog.adapter.ts";
import type { SessionFacts } from "../../stream/operation.types.ts";
import { required } from "../../stream/operation-value.policy.ts";
import { pressesTo } from "./agy-modes.policy.ts";
import { footer } from "./agy-picker.policy.ts";
import { pickerRosterOf } from "./agy-roster.policy.ts";
import type { TerminalOwner } from "./agy-terminal-owner.types.ts";

/** What the chat runs on: told when it opens, and again when AGY names the conversation it runs. */
function sessionFacts(connection: TerminalOwner, model: string | undefined): SessionFacts {
  const { roster } = connection;
  return {
    models: desktopModelsOf(roster && pickerRosterOf(roster), { prefix: connection.options.prefix }),
    servers: catalogRows(connection.profile, connection.tools.registered()).map((row) => ({
      name: required(row.name),
      status: required(row.status),
    })),
    model,
    cwd: process.cwd(),
    ...(connection.routes.omitted && { omitted: connection.routes.omitted }),
    hasQueuePromotion: connection.queueKey !== undefined,
  };
}

/** The model AGY's footer names now, as the roster does. */
function shownModel(connection: TerminalOwner): string | undefined {
  const { screen } = connection;
  if (screen === undefined) {
    return connection.options.model;
  }
  const shown = footer(screen.frame(), connection.keyboard.ui);
  const entry = connection.roster?.models.find((one) => one.label === shown?.name);
  if (shown === undefined || entry === undefined) {
    return connection.options.model;
  }
  return `${entry.id}-${shown.effort}`;
}

/** AGY starts in a mode of its own choice unless it is told another, and has no word for its first one: only its key. */
function askAboutAll(connection: TerminalOwner): void {
  const { mode, isUnasked } = connection.options.standard;
  const { ui } = connection.keyboard;
  const view = connection.keyboard.view();
  if (isUnasked === true || view === undefined || (mode !== undefined && mode !== "")) {
    return;
  }
  const presses = pressesTo("default", ui, view) ?? 0;
  if (presses > 0) {
    connection.put(ui.keys.mode.repeat(presses));
  }
}

/** AGY's editor is free: the chat is open, on the model AGY shows. */
function publishReady(connection: TerminalOwner, id: string): void {
  connection.opening = undefined;
  connection.log("standard native Desktop owner ready");
  askAboutAll(connection);
  const { fork } = connection.options.launch;
  if (fork !== undefined) {
    // AGY opened the conversation to fork and forks it with its own command. It names the new one at its next input.
    connection.keyboard.typeLine(connection.keyboard.ui.keys.fork);
  }
  const conversation = connection.currentOwner();
  connection.observe({
    kind: "ready",
    id,
    ...sessionFacts(connection, shownModel(connection)),
    ...(conversation !== undefined && { conversation }),
  });
}

/** AGY named the conversation it runs, which is this chat's name from now on. */
function publishIdentity(connection: TerminalOwner, conversation: string): void {
  connection.queries.identity = { conversation, model: undefined };
  connection.observe({
    kind: "nativeIdentity",
    id: conversation,
    ...sessionFacts(connection, shownModel(connection)),
    conversation,
  });
}

export { publishIdentity, publishReady };
