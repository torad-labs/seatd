import { desktopModelsOf } from "../../acp/acp-control-frames.policy.ts";
import { catalogRows } from "../../adapters/host-files/agy-terminal-catalog.adapter.ts";
import type { SessionFacts } from "../../stream/operation.types.ts";
import { required } from "../../stream/operation-value.policy.ts";
import { modeShown } from "./agy-modes.policy.ts";
import { footer } from "./agy-picker.policy.ts";
import { pickerRosterOf } from "./agy-roster.policy.ts";
import type { TerminalOwner } from "./agy-terminal-owner.types.ts";
import { disconnectReplies } from "./agy-terminal-transcript.adapter.ts";

/** What the chat runs on: told when it opens, and again when AGY names the conversation it runs. */
function sessionFacts(connection: TerminalOwner, model: string | undefined): SessionFacts {
  const { roster } = connection;
  return {
    models: desktopModelsOf(roster && pickerRosterOf(roster), { prefix: connection.options.prefix }),
    servers: catalogRows(connection.profile, connection.tools.registered(), connection.tools.off()).map(
      (row) => ({
        name: required(row.name),
        status: required(row.status),
      }),
    ),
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

/** AGY's editor is free: the chat is open, on the model AGY shows. */
function publishReady(connection: TerminalOwner, id: string): void {
  connection.opening = undefined;
  connection.mode = modeShown(connection.keyboard.ui, connection.keyboard.view());
  connection.log("standard native Desktop owner ready");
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

/**
 * AGY named the conversation it runs, which is this chat's name from now on. One it began in the place of another, as
 * when it is told to clear the chat, has a record of its own, and nothing that was addressed in the old one.
 */
function beginConversation(connection: TerminalOwner, conversation: string): void {
  if (connection.currentOwner() !== undefined) {
    disconnectReplies(connection);
    connection.childWire.cursors.clear();
    connection.routes.tasks.launches.clear();
    connection.transcriptWatch?.close();
    connection.transcriptWatch = undefined;
    connection.cursor = 0;
  }
  connection.queries.identity = { conversation, model: undefined };
  connection.observe({
    kind: "nativeIdentity",
    id: conversation,
    ...sessionFacts(connection, shownModel(connection)),
    conversation,
  });
}

export { beginConversation, publishReady };
