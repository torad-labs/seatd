/*
 * The agent conversation a check run created, and how the run asks the agent to delete it. The check never writes
 * the agent's own store: an agent's history is its own files, indexes and caches, which only the agent knows how to
 * change together. A run asks the agent's own delete command (`forget` in the check data, such as `agy conversations
 * clean --yes {session}`) for the one conversation it created, by the id the agent gave its own `session/new`. The
 * id is one argument, never shell source, and only a plain id is ever given; anything else asks nothing. A person's
 * override is `[]`, or the built-in command with its words renamed at most: argument by argument, each flag and
 * `{session}` where the built-in command has them, and a word, never a flag, where it has a word. An added flag such
 * as `--older-than` or an added word could turn a delete of one conversation into a delete of many, and a dropped
 * `--yes` leaves the agent asking a question nobody answers, on a run a session starts unseen.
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

/**
 * What is wrong with one argument of an overridden delete command against the built-in one's at the same place: a
 * flag or `{session}` must be the same, and a word may be renamed to another word, never to a flag or `{session}`.
 */
function argumentProblem(
  at: string,
  input: { readonly arg: string; readonly shipped: string },
): readonly string[] {
  const { arg, shipped } = input;
  const isFixed = shipped === SESSION || shipped.startsWith(FLAG_START);
  if (isFixed && arg !== shipped) {
    return [
      `${at} is ${arg} where the built-in delete command has ${shipped}; only its words may be renamed`,
    ];
  }
  if (!isFixed && (arg === SESSION || arg.startsWith(FLAG_START))) {
    return [
      `${at} is ${arg} where the built-in delete command has the word ${shipped}; a word may only be renamed`,
    ];
  }
  return [];
}

/**
 * What is wrong with a check's delete command: not one conversation by its id, or not the built-in command with its
 * words renamed at most.
 */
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
  return input.forget.flatMap((arg, index) =>
    argumentProblem(`${at}.forget[${String(index)}]`, { arg, shipped: input.shipped[index] ?? "" }),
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

export { forgetArgsOf, forgetProblems, heldBackBy, isForgetCommand };
