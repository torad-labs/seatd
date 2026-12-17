/*
 * The agent conversation a check run created, and only it: its id, as the agent gave it in answer to the run's own
 * `session/new`, put into the paths the check data names (`conversationFiles`). A path names one conversation's
 * files only when `{session}` is its whole last part, or that part before one extension, and the id is a plain one;
 * anything else names nothing, so nothing else under the agent's folder is ever touched.
 */

const SESSION = "{session}";
/** An id the agent gives a conversation: letters, digits and dashes, as a UUID is. */
const PLAIN_ID = /^[A-Za-z0-9][A-Za-z0-9-]{7,127}$/u;
const LAST_PART = /^\{session\}(?:\.[A-Za-z0-9]+)?$/u;
const HOME_PREFIX = "~/";

/** Whether a data path names one conversation's files: rooted, with `{session}` as its whole last part. */
function isConversationPath(path: string): boolean {
  const isRooted = path.startsWith("/") || path.startsWith(HOME_PREFIX);
  const parts = path.split("/");
  const last = parts.at(-1) ?? "";
  const isOnlyLast = parts.slice(0, -1).every((part) => !part.includes(SESSION) && part !== "..");
  return isRooted && isOnlyLast && LAST_PART.test(last);
}

/** The files of the conversation `id`, at `home`; none when the id is not a plain one. */
function conversationPathsOf(
  paths: readonly string[],
  input: { readonly id: string; readonly home: string },
): readonly string[] {
  if (!PLAIN_ID.test(input.id) || input.home === "" || !input.home.startsWith("/")) {
    return [];
  }
  return paths.filter(isConversationPath).map((path) => {
    let rooted = path;
    if (path.startsWith(HOME_PREFIX)) {
      rooted = `${input.home}/${path.slice(HOME_PREFIX.length)}`;
    }
    return rooted.replace(SESSION, input.id);
  });
}

export { conversationPathsOf, isConversationPath };
