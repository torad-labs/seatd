/*
 * The agent conversation a check run created, and how the run asks the agent to delete it. The check never writes
 * the agent's own store: an agent's history is its own files, indexes and caches, which only the agent knows how to
 * change together. A run asks the agent's own delete command (`forget` in the check data, such as `agy conversations
 * clean --yes {session}`) for the one conversation it created, by the id the agent gave its own `session/new`. The
 * id is one argument, never shell source, and only a plain id is ever given; anything else asks nothing.
 */

const SESSION = "{session}";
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

export { forgetArgsOf, isForgetCommand };
