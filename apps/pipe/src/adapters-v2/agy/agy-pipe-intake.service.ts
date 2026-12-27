import type { JsonRecord } from "../../acp/acp-json.types.ts";
import type { AgyContext } from "../../acp/agy-connection.types.ts";
import type { AgyMessage } from "./agy-pipe.types.ts";
import { instructionStepsOf, type Passage, passagesOf, systemStepsOf } from "./agy-pipe-context.policy.ts";

import { messageTextOf } from "./agy-pipe-lines.policy.ts";

/* What the next model call is given: the session's instructions, what came before, and the person's messages. */

const CONTEXT_TITLE = "From Claude Desktop, for the next message";

class AgyIntake {
  messages: AgyMessage[] = [];
  /** The messages `agy` was given, through a hook or over its pipe. */
  readonly given = new WeakSet<AgyMessage>();
  /** What `agy` is still to be told, by its text. */
  readonly context = new Map<string, AgyContext>();
  brief: readonly Passage[] = [];
  /** The marks of the passages the conversation holds. */
  held: ReadonlySet<string> = new Set();

  /** The session's instructions, given with the next model call where the conversation does not hold them. */
  instruct(brief: string | undefined): void {
    this.brief = passagesOf(brief ?? "");
  }

  /** `agy` keeps only its own summary of what came before, and the instructions are not in it. */
  compacted(): void {
    this.held = new Set();
  }

  /** Told once, though it comes again with a message that is given again before the next model call. */
  tell(context: AgyContext): void {
    this.context.set(context.text, context);
  }

  /** All of it, as the answer of the hook that runs before a model call. */
  take(): JsonRecord {
    const steps: JsonRecord[] = [];
    const marks = new Set(this.brief.map((passage) => passage.mark));
    if (marks.size !== this.held.size || [...marks].some((mark) => !this.held.has(mark))) {
      steps.push(...instructionStepsOf(this.brief, this.held));
      this.held = marks;
    }
    for (const context of this.context.values()) {
      steps.push(...systemStepsOf(CONTEXT_TITLE, context.text));
      context.onTold?.();
    }
    for (const message of this.messages) {
      steps.push({ userMessage: messageTextOf(message) });
      this.given.add(message);
    }
    this.context.clear();
    this.messages = [];
    if (steps.length === 0) {
      return {};
    }
    return { injectSteps: steps };
  }
}

export { AgyIntake };
