import type { SwitchWork } from "./pipe-model-switch-swap.types.ts";
import type { QuestionTracker } from "./pipe-questions.service.ts";
import type { LateStart } from "./pipe-start-late.service.ts";
import type { StdoutRelay } from "./pipe-stdout-relay.service.ts";
import type { ChangeQuestion, RunningNames } from "./pipe-switch-consent.policy.ts";

/* What the model switch asks of a Desktop seat about its program's work, and who hears that the work changed. */

interface SwitchWorkParts {
  readonly stdout: Pick<StdoutRelay, "runningWork">;
  readonly questions: Pick<QuestionTracker, "ask">;
  readonly late: LateStart | undefined;
}

interface SeatWork extends SwitchWork {
  /** What the program runs beside its turns has changed. */
  changed(): void;
}

/** `partsOf` is asked once the seat runs: what the relay hears first is the program's own output. */
function createSwitchWork(partsOf: () => SwitchWorkParts): SeatWork {
  const listeners: (() => void)[] = [];
  return {
    running: (): RunningNames => partsOf().stdout.runningWork(),
    onChanged: (listener: () => void): void => {
      listeners.push(listener);
    },
    ask: (question: ChangeQuestion, onAnswer: (picked: readonly string[]) => void): (() => void) =>
      partsOf().questions.ask(question, onAnswer),
    isUnpicked: (line: string): boolean => partsOf().late?.isUnpicked(line) === true,
    changed: (): void => {
      partsOf().late?.onWorkChanged();
      for (const listener of listeners) {
        listener();
      }
    },
  };
}

export { createSwitchWork };
