import { controlCancelRequest } from "../acp/acp-control-frames.policy.ts";
import type { OpenTurnWatch } from "./pipe-open-turn.service.ts";
import type { PendingPermission } from "./pipe-permission-answer.policy.ts";
import type { PendingQuestion } from "./pipe-questions.policy.ts";
import type { Insertion } from "./pipe-relay.types.ts";
import type { StdoutRelay } from "./pipe-stdout-relay.service.ts";
import type { PipeTimer } from "./pipe-timer.service.ts";

/*
 * What a seat's open prompts are answered against, for the tracker that follows them (`pipe-questions.service.ts`):
 * the prompts themselves, the program's input, and the gate that decides, at the moment an answer would be written,
 * whether the program still asks. An answer given here closes Desktop's own prompt, and Desktop's late reply to it
 * is dropped before it reaches the program.
 */

interface AnswerTarget {
  readonly stdout: Pick<StdoutRelay, "insertLine">;
  readonly openTurn: Pick<OpenTurnWatch, "clearProgramRequest" | "hasTurnStarted">;
  /** The open `AskUserQuestion` prompts. */
  readonly pending: Map<string, PendingQuestion>;
  /** The open requests to use any other tool. */
  readonly approvals: Map<string, PendingPermission>;
  /** Prompts of the running program answered here, whose racing Desktop reply is dropped. */
  readonly answered: Map<string, string>;
  insertToChild: ((line: string, isCurrent: () => boolean) => Promise<Insertion>) | undefined;
  /** Counts the programs that have run under the seat; an answer is written only to the one that asked. */
  generation: number;
  readonly timer: PipeTimer;
  isStopped: boolean;
}

/** One answer on its way to the program: the prompt it is for among the open ones, and the line that gives it. */
interface Answering {
  readonly id: string;
  readonly open: ReadonlyMap<string, PendingQuestion>;
  readonly match: PendingQuestion;
  readonly line: string;
  readonly behavior: "allow" | "deny";
}

function closePrompt(state: AnswerTarget, requestId: string): void {
  state.pending.delete(requestId);
  state.approvals.delete(requestId);
}

/** Once the program has the answer: it no longer waits on the prompt, and Desktop closes its own. */
function closeAnswered(state: AnswerTarget, requestId: string): void {
  state.openTurn.clearProgramRequest(requestId);
  state.stdout.insertLine(JSON.stringify(controlCancelRequest(requestId)));
}

/**
 * The answer is written only if, at the moment its turn to be written comes, the prompt is still the running
 * program's and still open: not answered in Desktop, withdrawn, ended with its turn, or given up on here. That same
 * moment takes it from the open prompts.
 */
function answerGate(
  state: AnswerTarget,
  { open, match }: Pick<Answering, "open" | "match">,
): { readonly isWriting: boolean; isCurrent(): boolean; giveUp(): void } {
  const askedIn = state.generation;
  let isGivenUp = false;
  const gate = {
    isWriting: false,
    isCurrent: (): boolean => {
      if (
        isGivenUp ||
        state.isStopped ||
        state.generation !== askedIn ||
        open.get(match.requestId) !== match
      ) {
        return false;
      }
      closePrompt(state, match.requestId);
      state.answered.set(match.requestId, match.toolUseId);
      gate.isWriting = true;
      return true;
    },
    giveUp: (): void => {
      isGivenUp = true;
    },
  };
  return gate;
}

export type { Answering, AnswerTarget };
export { answerGate, closeAnswered, closePrompt };
