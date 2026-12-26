import type { AgyConnection, JsonRecord } from "./acp.types.ts";
import { upstreamModelOf } from "./acp-args.policy.ts";
import { type AsideSession, answerAsideQuestion, answerAsideTitle } from "./acp-aside-answers.service.ts";
import { recordField, stringField } from "./acp-json.policy.ts";
import { askedModelOf } from "./acp-open.service.ts";
import { sessionTranscriptOf } from "./acp-session-commands.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import type { AgentAnswer } from "./agy-connection.types.ts";

/*
 * What Desktop asks of the model outside the session's conversation: a side question, and a title. `agy` answers only
 * within a conversation, so another `agy` is started for one answer, in a conversation of its own that is told what it
 * needs, and closed once it answered. The session's own `agy`, its turn and its transcript are not touched. It costs
 * one start and one model call an answer, so what the person did not ask for (Desktop's own recaps, `by: "app"`) is
 * not answered this way (`acp-aside-answers.service.ts`).
 */

const NO_TOOLS = "Answer from what you were told: no tool runs here.";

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
  const { connection, reason } = deps.startAgy({ hookEnv: state.hookEnv, isAside: true });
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

function asideOf(state: AcpSessionState): AsideSession {
  return {
    agent: "agy",
    answer: (words: string): Promise<string> => answerAside(state, words),
    transcript: () => sessionTranscriptOf(state),
    reply: (line: JsonRecord): void => {
      if (!state.isClosed) {
        state.deps.writeLine(line);
      }
    },
  };
}

function answerSideQuestion(state: AcpSessionState, requestId: string, request: JsonRecord): Promise<void> {
  return answerAsideQuestion(asideOf(state), requestId, request);
}

function writeGeneratedTitle(state: AcpSessionState, requestId: string, request: JsonRecord): Promise<void> {
  return answerAsideTitle(asideOf(state), requestId, request);
}

export { answerSideQuestion, writeGeneratedTitle };
