import { openCard } from "./acp-card-close.service.ts";
import { withdrawCard } from "./acp-card-settle.service.ts";
import { canUseToolRequest } from "./acp-control-frames.policy.ts";
import { tellSessionState } from "./acp-desktop-state.service.ts";
import { questionBatchesOf } from "./acp-elicitation.policy.ts";
import { observeOwnCard } from "./acp-hook-tools.service.ts";
import { promptAskedOf } from "./acp-prompt-asked.policy.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";

/*
 * A question the translator itself puts to the person, about something they asked of it: on the card `agy`'s own
 * questions are asked on. It is no call of `agy`'s, so nothing of it is drawn in the conversation or told to `agy`, and
 * it can be asked with no `agy` open. The session's hooks are told of it as of a question of `agy`'s
 * (`observeOwnCard`), so it is asked wherever the person's questions are, and closes there when it closes here. It closes as every card does (`acp-card-settle.service.ts`): answered, typed
 * over, or withdrawn once what it asks about has settled itself (`signal`).
 */

const TOOL = "AskUserQuestion";

interface OwnQuestion {
  readonly isPersistent?: boolean;
  readonly question: string;
  readonly choices: readonly { readonly label: string; readonly description: string }[];
  readonly signal: AbortSignal;
}

/** The choice the person picked, or what they wrote instead; nothing when the question closed without an answer. */
async function askOwnQuestion(state: AcpSessionState, asked: OwnQuestion): Promise<string | undefined> {
  const { question, choices, signal } = asked;
  const [batch] = questionBatchesOf([
    {
      rawQuestion: question,
      isMultiSelect: false,
      choices: choices.map(({ label, description }) => ({ constValue: label, rawTitle: label, description })),
    },
  ]);
  if (batch === undefined || state.isClosed || signal.aborted) {
    return undefined;
  }
  const questionId = state.deps.uuid();
  const toolUseId = `question_${questionId}`;
  const answered = Promise.withResolvers<string | undefined>();
  const withdraw = (): void => {
    withdrawCard(state, questionId, "withdrawn");
  };
  const session = (): { readonly sessionId: string } =>
    state.live ?? { sessionId: state.resumeSessionId ?? state.earlySessionId };
  const card = { name: TOOL, input: batch.cardInput, title: TOOL, trackedTask: undefined };
  openCard(state, questionId, {
    kind: "own_question",
    isPersistent: asked.isPersistent,
    batch,
    toolUseId,
    resolve: answered.resolve,
  });
  state.interaction.openPrompt(
    undefined,
    promptAskedOf(card, { prompt: questionId, native: toolUseId, ask: "question", call: toolUseId }),
  );
  signal.addEventListener("abort", withdraw, { once: true });
  tellSessionState(state, session());
  const tellClosed = observeOwnCard(state, { id: toolUseId, card });
  state.deps.writeLine(canUseToolRequest(questionId, { toolUseId, card }));
  const answer = await answered.promise;
  tellClosed(answer);
  signal.removeEventListener("abort", withdraw);
  if (!state.isClosed) {
    tellSessionState(state, session());
  }
  return answer;
}

export { askOwnQuestion };
