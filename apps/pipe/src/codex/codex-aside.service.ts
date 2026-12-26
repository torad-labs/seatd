import type { JsonRecord, TranscriptStore } from "../acp/acp.types.ts";
import {
  type AsideSession,
  answerAsideQuestion,
  answerAsideTitle,
} from "../acp/acp-aside-answers.service.ts";
import { controlError } from "../acp/acp-control-frames.policy.ts";
import { describeError } from "../acp/acp-error.policy.ts";
import { recordField, stringField } from "../acp/acp-json.policy.ts";
import type { CodexAsked, CodexConnection, CodexState } from "./codex.types.ts";
import { codexRosterFrom, greetCodex } from "./codex-greeting.service.ts";
import { noticeDecisionOf } from "./codex-notifications.policy.ts";
import { JSON_RPC_INTERNAL_ERROR, upstreamCodexModelOf } from "./codex-protocol.policy.ts";
import { turnEndOf, turnOutcomeOf } from "./codex-turn-outcomes.policy.ts";

/*
 * What Desktop asks of the model outside the session's conversation: a side question, and a title. A Codex is started
 * for the one answer, with none of the session's servers, on a thread of its own that Codex keeps nowhere
 * (`ephemeral`), may change nothing and is told the conversation as words. So its lines never mix with those of the
 * session's own Codex, and a restart of that one, its turn and its transcript are not touched. The person's own Codex
 * settings still apply to it, their connectors among them.
 */

const NO_TOOLS = "Answer from what you were told: nobody can be asked here.";

/** The session's transcript, with a Codex open or none. */
function codexTranscriptOf(state: CodexState): {
  readonly sessionId: string;
  readonly transcript: TranscriptStore;
} {
  const { live } = state;
  const sessionId = live?.sessionId ?? state.resumeSessionId ?? state.earlySessionId;
  return { sessionId, transcript: live?.transcript ?? state.deps.openTranscript(sessionId) };
}

/** Throws with why the turn Codex says is over, in `told`, ended without an answer. */
function failUnlessDone(told: JsonRecord): void {
  const end = turnEndOf(turnOutcomeOf(told).outcome);
  if (!end.isSuccess) {
    throw new Error(end.error ?? "codex stopped before it answered");
  }
}

/** What Codex last said by the end of its one turn; throws with why when the turn failed or Codex went first. */
async function saidOn(connection: CodexConnection): Promise<string> {
  let said = "";
  let sayingStep: string | undefined;
  for await (const message of connection.incoming()) {
    const told = recordField(message, "params") ?? {};
    const notice = noticeDecisionOf(stringField(message, "method") ?? "");
    if (message.id !== undefined) {
      connection.refuse(message.id, { code: JSON_RPC_INTERNAL_ERROR, message: NO_TOOLS });
    } else if (notice.kind === "text") {
      const step = stringField(told, "itemId");
      if (step !== sayingStep) {
        // Another message: what it said before was not the answer.
        sayingStep = step;
        said = "";
      }
      said += stringField(told, "delta") ?? "";
    } else if (notice.kind === "turn-completed") {
      failUnlessDone(told);
      return said.trim();
    }
  }
  throw new Error(connection.lastWords().trim() || "codex ended before it answered");
}

async function askOn(state: CodexState, connection: CodexConnection, words: string): Promise<void> {
  if (!(await greetCodex(connection))) {
    throw new Error(`codex initialize failed: ${connection.lastWords()}`);
  }
  const roster = state.live?.roster ?? (await codexRosterFrom(connection));
  const started = await connection.request("thread/start", {
    cwd: state.cwd,
    model: upstreamCodexModelOf(state.currentModel, roster, state.deps.prefix),
    approvalPolicy: "never",
    sandbox: "read-only",
    ephemeral: true,
  });
  let threadId: string | undefined;
  if (started.kind === "result") {
    threadId = stringField(recordField(started.result, "thread"), "id");
  }
  if (threadId === undefined) {
    throw new Error(`codex failed to start thread: ${connection.lastWords()}`);
  }
  const turn = await connection.request("turn/start", {
    threadId,
    input: [{ type: "text", text: words }],
    ...(state.effort !== undefined && { effort: state.effort }),
  });
  if (turn.kind === "refused") {
    throw new Error(turn.message);
  }
}

async function answerAside(state: CodexState, words: string): Promise<string> {
  const { connection, reason } = await state.deps.startCodex({
    cwd: state.cwd,
    launch: state.deps.launch,
    mcpServers: [],
    desktopServers: [],
  });
  if (connection === undefined) {
    throw new Error(reason);
  }
  // Closed with the session, which waits for no answer.
  state.asides.add(connection);
  try {
    if (state.isDesktopInputClosed) {
      throw new Error("the session ended before codex answered");
    }
    // Read from the start: Codex may ask something before its thread is open.
    const [said] = await Promise.all([saidOn(connection), askOn(state, connection, words)]);
    return said;
  } finally {
    state.asides.delete(connection);
    connection.close();
  }
}

function asideOf(state: CodexState): AsideSession {
  return {
    agent: "codex",
    answer: (words: string): Promise<string> => answerAside(state, words),
    transcript: () => codexTranscriptOf(state),
    reply: (line: JsonRecord): void => {
      if (!state.isDesktopInputClosed) {
        state.deps.writeLine(line);
      }
    },
  };
}

/** Answers `requestId` when `answered` fails, as it does when Codex could not be started or gave no answer. */
function answerWhenDone(state: CodexState, requestId: string, answered: Promise<void>): void {
  void answered.catch((error: unknown): void => {
    asideOf(state).reply(controlError(requestId, describeError(error)));
  });
}

function answerCodexSideQuestion(state: CodexState, { requestId, request }: CodexAsked): void {
  answerWhenDone(state, requestId, answerAsideQuestion(asideOf(state), requestId, request));
}

function writeCodexGeneratedTitle(state: CodexState, { requestId, request }: CodexAsked): void {
  answerWhenDone(state, requestId, answerAsideTitle(asideOf(state), requestId, request));
}

/** The session is ending: whoever still answers something aside is let go. */
function closeAsides(state: CodexState): void {
  for (const connection of state.asides) {
    connection.close();
  }
}

export { answerCodexSideQuestion, closeAsides, codexTranscriptOf, writeCodexGeneratedTitle };
