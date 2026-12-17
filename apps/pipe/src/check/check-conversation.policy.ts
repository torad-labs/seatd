import type { ConversationRows } from "./check-data.types.ts";

/*
 * The agent conversation a check run created, and only it: its id, as the agent gave it in answer to the run's own
 * `session/new`, put into the paths the check data names (`conversationFiles`). A path names one conversation's
 * files only when `{session}` is its whole last part, or that part before one extension, and the id is a plain one;
 * anything else names nothing, so nothing else under the agent's folder is ever touched. The agent's own index of
 * its conversations (`conversationRows`) loses only the rows whose id column holds that id.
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

/** A table or column name the data may give: letters, digits and underscores, never SQL. */
const SQL_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;

/** Whether the agent's index of conversations is named soundly: a rooted file, and plain table and column names. */
function isConversationRows(rows: ConversationRows): boolean {
  const isRooted = rows.database.startsWith("/") || rows.database.startsWith(HOME_PREFIX);
  const keys = Object.entries(rows.keys);
  return (
    isRooted &&
    !rows.database.split("/").includes("..") &&
    keys.length > 0 &&
    keys.every(([table, column]) => SQL_NAME.test(table) && SQL_NAME.test(column))
  );
}

/** The agent's index of conversations at `home`: its file's absolute path, or undefined when it names none. */
function conversationDatabaseOf(rows: ConversationRows, home: string): string | undefined {
  if (!(isConversationRows(rows) && home.startsWith("/"))) {
    return undefined;
  }
  if (rows.database.startsWith(HOME_PREFIX)) {
    return `${home}/${rows.database.slice(HOME_PREFIX.length)}`;
  }
  return rows.database;
}

/** Whether `id` is one the agent gives a conversation, and so one the run may remove the rows of. */
function isPlainId(id: string): boolean {
  return PLAIN_ID.test(id);
}

export { conversationDatabaseOf, conversationPathsOf, isConversationPath, isConversationRows, isPlainId };
