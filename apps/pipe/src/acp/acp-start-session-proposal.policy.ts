import type { JsonRecord } from "./acp.types.ts";
import { isJsonRecord, stringField } from "./acp-json.policy.ts";
import {
  CARD_ONLY_INITIATION,
  isMcpReplyError,
  mcpReplyTextOf,
  modelIntentOfArgs,
  type StartSessionModelIntent,
  startSessionModelIntentOf,
  toolCallArgsOf,
  trimmedField,
} from "./acp-start-session-model.policy.ts";

/*
 * Pure reading of `start_session` proposals for the model enforcer: a proposal (`initiation: "own_initiative"`) asks
 * for a model or effort Desktop does not rank as plainly as a direct start does, but answers with a card's `task_id`
 * and starts nothing. The session it becomes starts later, either when the model passes the card's `proposal_id` to
 * `start_session`, or when the user clicks Start on the card, which Desktop shows only as a new linked session with
 * the proposal's title and name. These helpers recognize each of those calls and replies, and match a linked session
 * to the proposal it came from.
 */

/** A card's id, as the reply names it after its `task_id:` label, which is not one. */
const TASK_ID_PATTERN = /\b(?<id>task_(?!id\b)[a-zA-Z0-9-]+)\b/u;

/** A proposal whose model or effort will need enforcing once its session starts, and how to know that session. */
interface StartSessionProposal {
  readonly intent: StartSessionModelIntent;
  readonly title: string | undefined;
  readonly name: string | undefined;
}

/** One row of `ccd_session_mgmt.list_sessions({ linked: true })`, as the tracker matches it. */
interface LinkedSession {
  readonly sessionId: string;
  readonly title: string | undefined;
  readonly name: string | undefined;
}

/** A `start_session` proposal that asks for a model or effort with its brief; `undefined` for any other call. */
function proposalOf(serverName: string, message: JsonRecord): StartSessionProposal | undefined {
  const args = toolCallArgsOf(serverName, message, "start_session");
  if (args === undefined || stringField(args, "initiation") !== CARD_ONLY_INITIATION) {
    return undefined;
  }
  const intent = modelIntentOfArgs(args);
  if (intent === undefined) {
    return undefined;
  }
  return { intent, title: trimmedField(args, "title"), name: trimmedField(args, "name") };
}

/** The proposal a `start_session` call starts by its `proposal_id`. */
function startedProposalIdOf(serverName: string, message: JsonRecord): string | undefined {
  const args = toolCallArgsOf(serverName, message, "start_session");
  if (args === undefined) {
    return undefined;
  }
  return trimmedField(args, "proposal_id");
}

/** The proposal a `dismiss_task` call withdraws. */
function dismissedTaskIdOf(serverName: string, message: JsonRecord): string | undefined {
  const args = toolCallArgsOf(serverName, message, "dismiss_task");
  if (args === undefined) {
    return undefined;
  }
  return trimmedField(args, "task_id");
}

/** The card's `task_id` a proposal's reply names. */
function proposedTaskIdOf(reply: JsonRecord | undefined): string | undefined {
  if (isMcpReplyError(reply)) {
    return undefined;
  }
  return TASK_ID_PATTERN.exec(mcpReplyTextOf(reply))?.groups?.id;
}

/** The rows of a `list_sessions` reply, which carries them as a JSON array in its text. */
function linkedSessionsOf(reply: JsonRecord | undefined): LinkedSession[] {
  if (isMcpReplyError(reply)) {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(mcpReplyTextOf(reply));
  } catch (error: unknown) {
    if (error instanceof SyntaxError) {
      return [];
    }
    throw error;
  }
  if (!Array.isArray(parsed)) {
    return [];
  }
  return parsed.filter(isJsonRecord).flatMap((row): LinkedSession[] => {
    const sessionId = stringField(row, "sessionId");
    if (sessionId === undefined) {
      return [];
    }
    return [{ sessionId, title: trimmedField(row, "title"), name: trimmedField(row, "name") }];
  });
}

/** Whether `session` is the one `proposal` became: by its name when the proposal gave one, else by its title. */
function isSessionOf(session: LinkedSession, proposal: StartSessionProposal): boolean {
  if (proposal.name !== undefined) {
    return session.name === proposal.name;
  }
  return proposal.title !== undefined && session.title === proposal.title;
}

/** Whether the enforcer acts on Desktop's answer to `message`: a start, a proposal, its start, or its dismissal. */
function isEnforcerCall(serverName: string, message: JsonRecord): boolean {
  return (
    startSessionModelIntentOf(serverName, message) !== undefined ||
    proposalOf(serverName, message) !== undefined ||
    startedProposalIdOf(serverName, message) !== undefined ||
    dismissedTaskIdOf(serverName, message) !== undefined
  );
}

export type { LinkedSession, StartSessionProposal };
export {
  dismissedTaskIdOf,
  isEnforcerCall,
  isSessionOf,
  linkedSessionsOf,
  proposalOf,
  proposedTaskIdOf,
  startedProposalIdOf,
};
