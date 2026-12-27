/** Stands in an argv for the harness session it resumes, which no verb answers (docs/cli-reference.md section 5). */
const SESSION_STAND_IN = "{session}";

/** The argv the verbs show of a launch: the session it resumes is written as `{session}` wherever it appears. */
export function shownArgvOf(argv: readonly string[], session: string | undefined): readonly string[] {
  if (session === undefined || session.length === 0) {
    return argv;
  }
  return argv.map((argument) => argument.replaceAll(session, SESSION_STAND_IN));
}
