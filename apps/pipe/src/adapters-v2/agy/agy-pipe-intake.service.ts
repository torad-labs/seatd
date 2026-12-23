import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { systemStepsOf } from "./agy-pipe-context.policy.ts";

/* What the next model call is given: the session's instructions, what came before, and the person's messages. */

const BRIEF_TITLE = "Session instructions from Claude Desktop";
const HISTORY_TITLE = "The conversation before this message";

class AgyIntake {
  messages: string[] = [];
  context: JsonRecord[] = [];
  brief: string | undefined;
  isBriefDue: boolean;

  constructor() {
    this.isBriefDue = false;
  }

  /** The session's instructions, given with the next model call and again after each compaction. */
  instruct(brief: string | undefined): void {
    if (brief !== this.brief) {
      this.brief = brief;
      this.isBriefDue = brief !== undefined;
    }
  }

  /** `agy` keeps only its own summary of what came before, and the instructions are not in it. */
  compacted(): void {
    this.isBriefDue = this.brief !== undefined;
  }

  recall(history: string): void {
    this.context.push(...systemStepsOf(HISTORY_TITLE, history));
  }

  takeMessages(): string | undefined {
    const { messages } = this;
    this.messages = [];
    if (messages.length === 0) {
      return undefined;
    }
    return messages.join("\n\n");
  }

  /** All of it, as the answer of the hook that runs before a model call. */
  take(): JsonRecord {
    const steps: JsonRecord[] = [];
    if (this.isBriefDue && this.brief !== undefined) {
      steps.push(...systemStepsOf(BRIEF_TITLE, this.brief));
    }
    steps.push(...this.context, ...this.messages.map((text) => ({ userMessage: text })));
    this.isBriefDue = false;
    this.context = [];
    this.messages = [];
    if (steps.length === 0) {
      return {};
    }
    return { injectSteps: steps };
  }
}

export { AgyIntake };
