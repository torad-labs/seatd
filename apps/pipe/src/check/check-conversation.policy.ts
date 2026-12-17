/*
 * The agent conversation a check run created, and how the run asks the agent to delete it. The check never writes
 * the agent's own store: an agent's history is its own files, indexes and caches, which only the agent knows how to
 * change together. A run asks the agent's own delete command (`forget` in the check data, such as `agy conversations
 * clean --yes {session}`) for the one conversation it created, by the id the agent gave its own `session/new`. The
 * id is one argument, never shell source, and only a plain id is ever given; anything else asks nothing. A person's
 * override is `[]`, or the built-in command with its words renamed at most: as many arguments, `{session}` once, and
 * no flag the built-in command lacks. An added flag such as `--older-than`, or an added word, could turn a delete of
 * one conversation into a delete of many, on a run a session starts unseen.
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

/** What is wrong with a check's delete command: not one conversation by its id, or a flag the built-in one lacks. */
function forgetProblems(
  at: string,
  input: { readonly forget: readonly string[]; readonly shipped: readonly string[] },
): readonly string[] {
  if (input.forget.length === 0) {
    return [];
  }
  if (!isForgetCommand(input.forget)) {
    return [
      `${at}.forget must be empty, or give the agent's delete command with {session} as one whole argument, once`,
    ];
  }
  if (input.shipped.length === 0) {
    return [`${at}.forget must be [] for a harness with no built-in delete command`];
  }
  if (input.forget.length !== input.shipped.length) {
    return [
      `${at}.forget must have the built-in delete command's ${String(input.shipped.length)} arguments (${input.shipped.join(" ")}), renamed at most, so nothing can be added; or give []`,
    ];
  }
  return wideningFlagsOf(input.forget, input.shipped).map(
    (flag) =>
      `${at}.forget adds ${flag}, which the built-in delete command does not hold and which could delete more than the run's conversation; give [] or only the built-in command's flags`,
  );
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

export { forgetArgsOf, forgetProblems, heldBackBy, isForgetCommand, wideningFlagsOf };
