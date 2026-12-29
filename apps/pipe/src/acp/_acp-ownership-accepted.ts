/*
 * The invariants of the ownership model by name (`_acp-ownership-model-checks.ts`), and what a violation of one says.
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
  /** What it was about: the same words for the same kind of failure. */
  readonly subject: string;
  /** The operation it was seen after, by its place in the run; the count of operations for the run's end. */
  readonly step: number;
  readonly during: string;
}

/** A violation as one line: what failed, and after which operation. */
function nameOf(violation: Violation): string {
  return `${violation.invariant}: ${violation.subject} (after operation ${violation.step}, ${violation.during})`;
}

export type { Violation };
export { nameOf };
