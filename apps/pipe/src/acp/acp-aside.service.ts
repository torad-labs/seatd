import type { AgyConnection, JsonRecord } from "./acp.types.ts";
import { upstreamModelOf } from "./acp-args.policy.ts";
import { sideHistoryOf, sideQuestionWords, titleIn, titleWords } from "./acp-aside.policy.ts";
import { controlError, controlOk } from "./acp-control-frames.policy.ts";
import { unsupportedReplyOf } from "./acp-desktop-commands.policy.ts";
import { handoffPromptOf } from "./acp-handoff.policy.ts";
import { recordField, stringField } from "./acp-json.policy.ts";
import { askedModelOf } from "./acp-open.service.ts";
import { sessionTranscriptOf } from "./acp-session-commands.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import { appendGeneratedTitle } from "./acp-session-title.service.ts";
import type { AgentAnswer } from "./agy-connection.types.ts";

/*
 * What Desktop asks of the model outside the session's conversation: a side question, and a title. `agy` answers only
 * within a conversation, so another `agy` is started for one answer, in a conversation of its own that is told what it
 * needs, and closed once it answered. The session's own `agy`, its turn and its transcript are not touched. It costs
 * one start and one model call an answer, so what the person did not ask for (Desktop's own recaps, `by: "app"`) is
 * not answered this way.
 */

const NO_TOOLS = "Answer from what you were told: no tool runs here.";
const BY_DESKTOP = "app";

/** What `agy` says until its connection closes, but for what it said before a call. It is let run none. */
async function saidOn(connection: AgyConnection): Promise<string> {
  let said = "";
  for await (const news of connection.incoming()) {
    if (news.kind === "ask" || news.kind === "question") {
      connection.refuse(news.id, NO_TOOLS);
    } else if (news.kind === "update") {
      const kind = stringField(news.update, "sessionUpdate");
      if (kind === "tool_call") {
        said = "";
      } else if (kind === "agent_message_chunk") {
        said += stringField(recordField(news.update, "content"), "text") ?? "";
      }
    }
  }
  return said.trim();
}

/** Why the answer is none; nothing when `agy` ended its turn by itself. */
function failureOf(answer: AgentAnswer, connection: AgyConnection): string | undefined {
  if (answer.kind === "refused") {
    return answer.message;
  }
  if (answer.kind === "ended") {
    return connection.lastWords().trim() || "agy ended before it answered";
  }
  return undefined;
}

/** What `agy` answers to `words`, on the session's model and effort, in a conversation that ends with the answer. */
async function answerAside(state: AcpSessionState, words: string): Promise<string> {
  const { deps } = state;
  const { connection, reason } = deps.startAgy(deps.launch, { hookEnv: state.hookEnv, isAside: true });
  if (connection === undefined) {
    throw new Error(reason);
  }
  // Closed with the session, as one still opening is.
  state.openingConnections.add(connection);
  try {
    const roster = state.live?.roster ?? (await deps.readAgyRoster());
    const asked = askedModelOf(deps, state.currentModel);
    let model: string | undefined;
    if (asked !== undefined) {
      model = upstreamModelOf(asked, roster, deps.prefix);
    }
    const opened = await connection.open({ conversation: undefined, model, effort: state.currentEffort });
    if (opened.kind === "failed") {
      throw new Error(opened.reason ?? connection.lastWords());
    }
    const saying = saidOn(connection);
    const answer = await connection.prompt({
      blocks: [{ type: "text", text: words }],
      context: [],
      isPlan: false,
    });
    connection.close();
    const said = await saying;
    const failure = failureOf(answer, connection);
    if (failure !== undefined) {
      throw new Error(failure);
    }
    return said;
  } finally {
    state.openingConnections.delete(connection);
    connection.close();
  }
}

async function answerSideQuestion(
  state: AcpSessionState,
  requestId: string,
  request: JsonRecord,
): Promise<void> {
  const question = stringField(request, "question");
  const history = sideHistoryOf(request);
  if (question === undefined || history === undefined) {
    state.deps.writeLine(
      controlError(
        requestId,
        "side_question: question must be a string and history an array of {question, response} strings",
      ),
    );
    return;
  }
  if (request.by === BY_DESKTOP) {
    state.deps.writeLine(
      unsupportedReplyOf(
        requestId,
        "side_question is not offered on agy for Desktop's own recaps: each answer starts another agy",
      ),
    );
    return;
  }
  const handoff = handoffPromptOf(await sessionTranscriptOf(state).transcript.readExisting());
  const response = await answerAside(state, sideQuestionWords(question, { handoff, history }));
  if (!state.isClosed) {
    state.deps.writeLine(controlOk(requestId, { response }));
  }
}

async function writeGeneratedTitle(
  state: AcpSessionState,
  requestId: string,
  request: JsonRecord,
): Promise<void> {
  const description = stringField(request, "description");
  if (description === undefined) {
    state.deps.writeLine(controlError(requestId, "generate_session_title: description must be a string"));
    return;
  }
  const title = titleIn(await answerAside(state, titleWords(description)));
  if (title === undefined) {
    throw new Error("generate_session_title: agy answered with no title");
  }
  if (request.persist === true) {
    const { sessionId, transcript } = sessionTranscriptOf(state);
    await appendGeneratedTitle(transcript, { sessionId, title });
  }
  if (!state.isClosed) {
    state.deps.writeLine(controlOk(requestId, { title }));
  }
}

export { answerSideQuestion, writeGeneratedTitle };
