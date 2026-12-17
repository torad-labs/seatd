/*
 * The agent conversation a check run created, and how the run asks the agent to delete it. The check never writes
 * the agent's own store: an agent's history is its own files, indexes and caches, which only the agent knows how to
 * change together. A run asks the agent's own delete command (`forget` in the check data, such as `agy conversations
 * clean --yes {session}`) for the one conversation it created, by the id the agent gave its own `session/new`. The
 * id is one argument, never shell source, and only a plain id is ever given; anything else asks nothing. A person's
 * override may rename the command's words but add no flag the built-in command lacks: a flag such as `--older-than`
 * could turn a delete of one conversation into a delete of many, on a run a session starts unseen.
 */

const SESSION = "{session}";
const FLAG_START = "-";
/** An id the agent gives a conversation: letters, digits and dashes, as a UUID is. */
const PLAIN_ID = /^[A-Za-z0-9][A-Za-z0-9-]{7,127}$/u;

/** Whether the agent's delete command names the conversation as one whole argument, and only once. */
function isForgetCommand(args: readonly string[]): boolean {
  return (
    args.filter((arg) => arg === SESSION).length === 1 &&
    args.every((arg) => arg === SESSION || !arg.includes(SESSION))
  );
}

/** The arguments that ask the agent to delete conversation `id`; none when the command or the id is not sound. */
function forgetArgsOf(args: readonly string[], id: string): readonly string[] | undefined {
  if (args.length === 0 || !isForgetCommand(args) || !PLAIN_ID.test(id)) {
    return undefined;
  }
  return args.map((arg) => {
    if (arg === SESSION) {
      return id;
    }
    return arg;
  });
}

/** The flags in `args` that the built-in delete command `shipped` does not hold, each of which could widen it. */
function wideningFlagsOf(args: readonly string[], shipped: readonly string[]): readonly string[] {
  return args.filter((arg) => arg.startsWith(FLAG_START) && !shipped.includes(arg));
}

/**
 * Why a run must not ask the agent to delete its conversation, or undefined when it asks: a kept run keeps it, and
 * while a process of the run outlived its end the agent may still be writing that conversation.
 */
function heldBackBy(input: {
  readonly isKept: boolean;
  readonly left: number;
  readonly agent: string;
}): string | undefined {
  if (input.isKept) {
    return "the run was kept";
  }
  if (input.left > 0) {
    return `${String(input.left)} process(es) of the run outlived it, so ${input.agent} may still be writing it; delete it with ${input.agent} once they end`;
  }
  return undefined;
}

export { forgetArgsOf, heldBackBy, isForgetCommand, wideningFlagsOf };
