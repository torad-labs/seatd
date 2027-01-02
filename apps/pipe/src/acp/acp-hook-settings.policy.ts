/*
 * Claude Code's settings hooks as `seatd-pipe --agy` runs them for an `agy` session. A settings file's `hooks` maps an
 * event to matcher groups, each `{matcher?, hooks: [{type: "command", command, timeout?, async?}]}`; only `command` hooks run
 * (a `prompt` or `agent` hook asks a Claude model, which an `agy` session has none of). Sources are read in Claude
 * Code's order (managed, user, project, local, then Desktop's `--settings` and each `--extra-settings` file) and their
 * groups are concatenated per event, as Splice's `LoginInterception.concat` merges overlays: no source replaces
 * another's hooks. `disableAllHooks: true` turns off the hooks of its own source's tier and of those below it, and in
 * managed settings every hook; there, `allowManagedHooksOnly: true` keeps only the managed hooks. A matcher is a
 * tool-name pattern for PreToolUse and PostToolUse (absent, empty and `*` match all; otherwise a whole-name regular
 * expression, `Edit|Write` included) and a source (`startup`, `resume`) for SessionStart; other events ignore it. One
 * that does not compile takes nothing, and the log names it.
 */

const MATCH_ALL = "*";

/** A matcher as the pattern of a whole name, or nothing when it is not a regular expression. */
function matcherPatternOf(matcher: string): RegExp | undefined {
  try {
    return new RegExp(`^(?:${matcher})$`, "u");
  } catch (error: unknown) {
    if (error instanceof SyntaxError) {
      return undefined;
    }
    throw error;
  }
}

/** Whether a group's matcher takes `subject` (a tool name, or SessionStart's source). */
function matcherTakes(matcher: string | undefined, subject: string): boolean {
  if (matcher === undefined || matcher.length === 0 || matcher === MATCH_ALL) {
    return true;
  }
  return matcherPatternOf(matcher)?.test(subject) === true;
}

export { matcherPatternOf, matcherTakes };
