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
 * (`_acp-ownership-sequences-later.ts`).
 */
const ACCEPTED: readonly Accepted[] = [
  {
    invariant: "every command that may still run keeps a row Desktop can stop",
    condition: "one of two calls left running under one task name was left with no row of its own",
    reason:
      "Two launches of different call ids are announced at one step, and agy leaves each call running as that " +
      "step's task. The main branch does the same as this work, so it is not this work's to change: a task id " +
      "already tracked is not registered again (acp-turn-external-tasks.service.ts:47-50), each call's own row ends " +
      "on its answer (acp-turn.service.ts:171-179), and a Stop of the one task row is refused with neither command " +
      "signalled, because the name's launch record holds two launches (acp-command-stop.adapter.ts:189-218); the " +
      "lines are those of main at ffb30403. Replayed there with main's own session, hook, witness and stop " +
      "adapters, operation for operation: one task row is shown, both calls' own rows are told their end, the " +
      "Stop of the task row is answered that more than one command could belong to the task, and both commands " +
      "run on. Whether agy ever names one task for two calls is not known. Nothing but this shape is excused: a " +
      "Stop of that row that signals either command, or the row told over while either runs, fails as before.",
    acceptedBy: "the seatd maintainers, December 2026",
  },
];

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
