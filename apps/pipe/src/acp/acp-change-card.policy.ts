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

/** What a choice does: the changes wait, are made now, or are dropped. */
type ChoiceKind = "wait" | "now" | "keep";

interface ChangeCard {
  readonly question: string;
  readonly choices: readonly Choice[];
  /** Whether it was written for messages that are held. */
  readonly isForMessages: boolean;
  /** What is said in its place once it is no longer shown by itself: what waits, and how to go on. */
  readonly aside: string;
  /** The choice `words` name, whatever their case: typed, a choice does what its button does. */
  kindOf(words: string | undefined): ChoiceKind | undefined;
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
  const named = new Map<string, ChoiceKind>([
    [WAIT.toLowerCase(), "wait"],
    [NOW.toLowerCase(), "now"],
    [KEEP.toLowerCase(), "keep"],
    [`send with ${input.model}`.toLowerCase(), "keep"],
  ]);
  const rest = {
    isForMessages,
    aside: `${waits} To go on, send "${NOW.toLowerCase()}" or "${keep.label.toLowerCase()}", or pick the setting once more for the choices.`,
    kindOf: (words: string | undefined): ChoiceKind | undefined =>
      named.get(words?.trim().toLowerCase() ?? ""),
  };
  if (input.isWaiting) {
    return { question: `Waiting. ${waits} What should happen instead?`, choices: [now, keep], ...rest };
  }
  const wait: Choice = {
    label: WAIT,
    description: `Applies it once ${work} has ended. This card stays, with the other two choices.`,
  };
  return { question: `${waits} What should happen?`, choices: [wait, now, keep], ...rest };
}

export type { ChangeCard, ChoiceKind };
export { changeCardOf };
