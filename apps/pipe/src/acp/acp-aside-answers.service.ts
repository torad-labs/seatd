import type { JsonRecord, TranscriptStore } from "./acp.types.ts";
import { sideHistoryOf, sideQuestionWords, titleIn, titleWords } from "./acp-aside.policy.ts";
import { controlError, controlOk } from "./acp-control-frames.policy.ts";
import { unsupportedReplyOf } from "./acp-desktop-commands.policy.ts";
import { handoffPromptOf } from "./acp-handoff.policy.ts";
import { stringField } from "./acp-json.policy.ts";
import { appendGeneratedTitle } from "./acp-session-title.service.ts";

/*
 * How Desktop's side question and title are answered on any translated session: each is put, as words, to an agent
 * started for that one answer. Which agent, and how it is started, is the session's (`acp-aside.service.ts` for `agy`,
 * `codex-aside.service.ts` for Codex).
 */

interface AsideSession {
  /** The agent's name as Desktop is told it. */
  readonly agent: "agy" | "codex";
  /** What the agent answers to `words`, apart from the session's conversation; throws with why when it has none. */
  answer(words: string): Promise<string>;
  transcript(): { readonly sessionId: string; readonly transcript: TranscriptStore };
  /** Answers Desktop, unless the session closed meanwhile. */
  reply(line: JsonRecord): void;
}

const BY_DESKTOP = "app";

async function answerAsideQuestion(
  session: AsideSession,
  requestId: string,
  request: JsonRecord,
): Promise<void> {
  const question = stringField(request, "question");
  const history = sideHistoryOf(request);
  if (question === undefined || history === undefined) {
    session.reply(
      controlError(
        requestId,
        "side_question: question must be a string and history an array of {question, response} strings",
      ),
    );
    return;
  }
  if (request.by === BY_DESKTOP) {
    session.reply(
      unsupportedReplyOf(
        requestId,
        `side_question is not offered on ${session.agent} for Desktop's own recaps: each answer starts another ${session.agent}`,
      ),
    );
    return;
  }
  const handoff = handoffPromptOf(await session.transcript().transcript.readExisting());
  const response = await session.answer(sideQuestionWords(question, { handoff, history }));
  session.reply(controlOk(requestId, { response }));
}

async function answerAsideTitle(
  session: AsideSession,
  requestId: string,
  request: JsonRecord,
): Promise<void> {
  const description = stringField(request, "description");
  if (description === undefined) {
    session.reply(controlError(requestId, "generate_session_title: description must be a string"));
    return;
  }
  const title = titleIn(await session.answer(titleWords(description)));
  if (title === undefined) {
    throw new Error(`generate_session_title: ${session.agent} answered with no title`);
  }
  if (request.persist === true) {
    const { sessionId, transcript } = session.transcript();
    await appendGeneratedTitle(transcript, { sessionId, title });
  }
  session.reply(controlOk(requestId, { title }));
}

export type { AsideSession };
export { answerAsideQuestion, answerAsideTitle };
