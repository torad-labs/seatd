/*
 * The invariants of the ownership model by name (`_acp-ownership-model-checks.ts`), what a violation of one says,
 * and the table of the violations the owner has accepted.
 */

type Invariant =
  | "a signal reaches only the process of the invocation the Stop names"
  | "evidence that is unknown on the way to a Stop means no signal"
  | "no outcome is claimed without confirmation"
  | "every other live process runs on and is sent no signal"
  | "no record is removed while the evidence of whose it is cannot be read"
  | "every command that may still run keeps a row Desktop can stop";

interface Violation {
  readonly invariant: Invariant;
  /** What it was about: the same words for the same kind of failure, so a table can name it. */
  readonly subject: string;
  /** The operation it was seen after, by its place in the run; the count of operations for the run's end. */
  readonly step: number;
  readonly during: string;
}

/** A violation the owner has accepted: which invariant, under which condition, why, and who said so. */
interface Accepted {
  readonly invariant: Invariant;
  /** The violation's subject, word for word. */
  readonly condition: string;
  readonly reason: string;
  readonly acceptedBy: string;
}

/**
 * The accepted exceptions. The model reads this table and nothing else to excuse a violation. An entry goes in only
 * on the owner's word, with the owner's name in it, and excuses one shape: the one the model has those words for and
 * no other (`_acp-ownership-inventory.ts`). Its control shows the shape and that nothing else comes with it
 * (`_acp-ownership-sequences-later.ts`). None is accepted now.
 */
const ACCEPTED: readonly Accepted[] = [];

function isAccepted(violation: Violation): boolean {
  return ACCEPTED.some(
    (accepted) => accepted.invariant === violation.invariant && accepted.condition === violation.subject,
  );
}

/** A violation as one line: what failed, and after which operation. */
function nameOf(violation: Violation): string {
  return `${violation.invariant}: ${violation.subject} (after operation ${violation.step}, ${violation.during})`;
}

export type { Violation };
export { ACCEPTED, isAccepted, nameOf };
