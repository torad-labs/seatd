/*
 * The card a person is shown while a change of model, effort or folder waits for `agy`'s work to end
 * (`acp-change-boundary.service.ts`): what waits, what it waits for, and the ways past the wait, each named by what it
 * does. A script client is sent the same card and answers with the same names.
 */

const WAIT = "Wait";
const NOW = "Switch now";
const KEEP = "Keep current settings";

interface CardInput {
  /** The changes that wait, as the person named them. */
  readonly changes: readonly string[];
  /** The model that answers until they are made, by the name the picker shows. */
  readonly model: string;
  /** What `agy` runs that a switch would end: its turn, and each command or subagent by its description. */
  readonly work: readonly string[];
  /** How many messages are held behind the changes. */
  readonly held: number;
  /** The person already chose to wait: the card stays, with the ways past the wait. */
  readonly isWaiting: boolean;
}

interface Choice {
  readonly label: string;
  readonly description: string;
}

interface ChangeCard {
  readonly question: string;
  readonly choices: readonly Choice[];
  /** The label of the choice that drops the changes. */
  readonly keep: string;
  /** Whether it was written for messages that are held. */
  readonly isForMessages: boolean;
}

function heldWords(held: number): string {
  if (held === 1) {
    return "1 message is held";
  }
  return `${held} messages are held`;
}

function changeCardOf(input: CardInput): ChangeCard {
  const changes = input.changes.join(", ");
  let work = "its current work";
  if (input.work.length > 0) {
    work = input.work.join(", ");
  }
  const isForMessages = input.held > 0;
  let keep: Choice = { label: KEEP, description: `Drops ${changes}. Gemini goes on with ${work}.` };
  let waits = `${changes} is applied once Gemini has finished ${work}. Messages sent until then are held.`;
  if (isForMessages) {
    keep = {
      label: `Send with ${input.model}`,
      description: `Drops ${changes} and sends what is held now. Gemini goes on with ${work}.`,
    };
    waits = `${heldWords(input.held)}: ${changes} is applied once Gemini has finished ${work}.`;
  }
  const now: Choice = { label: NOW, description: `Ends ${work}. The conversation is kept.` };
  if (input.isWaiting) {
    const question = `Waiting. ${waits} What should happen instead?`;
    return { question, choices: [now, keep], keep: keep.label, isForMessages };
  }
  const wait: Choice = {
    label: WAIT,
    description: `Applies it once ${work} has ended. This card stays, with the other two choices.`,
  };
  return {
    question: `${waits} What should happen?`,
    choices: [wait, now, keep],
    keep: keep.label,
    isForMessages,
  };
}

export type { ChangeCard };
export { changeCardOf, NOW };
