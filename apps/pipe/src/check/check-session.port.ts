import type { JsonRecord } from "../acp/acp-json.types.ts";
import type { CardChoice } from "./check-card.policy.ts";
import type { Observation } from "./check-timeline.types.ts";

/*
 * One running translator, as the check's driver sees it: the timeline so far, a way to write a line to it as
 * Desktop, and word when anything new is seen. `check-session.adapter.ts` is the real one, a translator started from
 * this build with the real agent behind it; a test can stand in a timeline of its own.
 */

interface CheckSession {
  /** Everything seen so far, in the order it was seen. */
  timeline(): readonly Observation[];
  /** Writes one line to the translator as Desktop and puts it on the timeline. */
  write(record: JsonRecord): void;
  /** Calls `listener` whenever something new is seen, until the returned function is called. */
  watch(listener: () => void): () => void;
  /** The time now, in milliseconds since the epoch. */
  now(): number;
  /**
   * Ends the agent running now as a person's kill does: a stop signal, sent to its recorder, which passes it on. Answers
   * what became of the signal (`sent`, or why it was not), and the translator then starts the agent again as it does
   * for a person.
   */
  endAgent(): string;
  /** Counts the run's processes whose command line holds `command`, and puts the count on the timeline. */
  look(command: string): Promise<void>;
  /**
   * Says what the person does, from now on, with the card written for a message held behind a change of model
   * (`check-card.policy.ts`); with none, they wait.
   */
  decide(choice: CardChoice | undefined): void;
}

export type { CheckSession };
