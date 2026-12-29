/**
 * A harness session id names a file: a harness keeps a session in `<sessionId>.jsonl`, or ends a
 * session file's name with it. So an id is a plain file-name token, with no separator and no leading dot or
 * dash: the path joined from it never leaves the harness's folder, and the harness never reads it as a
 * flag (docs/cli-reference.md). This is the rule the transcript lookup holds at the join.
 */
const SESSION_FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;
/** The last C0 control character, and DEL: the codes a session id must not carry. */
const LAST_C0_CONTROL_CODE = 0x1f;
const DEL_CODE = 0x7f;
const CONTROL_CHARACTER_REFUSAL = "session id contains control characters";
const LEADING_DASH_REFUSAL = "session id must not start with -";

type SessionIdRefusal =
  | typeof SESSION_ID_RULE
  | typeof CONTROL_CHARACTER_REFUSAL
  | typeof LEADING_DASH_REFUSAL;

export function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= LAST_C0_CONTROL_CODE || code === DEL_CODE) {
      return true;
    }
  }
  return false;
}

/** Whether a session id says something: present and not only whitespace. A blank one counts as none given. */
export function isGivenSessionId(sessionId: string | undefined): sessionId is string {
  return sessionId !== undefined && sessionId.trim().length > 0;
}

/** The refusal for an id that is not a plain file-name token, control characters and a leading dash aside. */
export const SESSION_ID_RULE =
  "session id must be a file name: letters, digits, '.', '_' and '-', starting with a letter or digit";

/**
 * Why a session id given to a verb is refused, or undefined when it may be used. None given, or a blank
 * one, is never refused: it means no session was named.
 */
export function sessionIdRefusal(sessionId: string | undefined): SessionIdRefusal | undefined {
  if (!isGivenSessionId(sessionId)) {
    return undefined;
  }
  if (hasControlCharacter(sessionId)) {
    return CONTROL_CHARACTER_REFUSAL;
  }
  if (sessionId.startsWith("-")) {
    return LEADING_DASH_REFUSAL;
  }
  if (SESSION_FILE_NAME.test(sessionId)) {
    return undefined;
  }
  return SESSION_ID_RULE;
}
