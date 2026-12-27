import { expect, test } from "bun:test";
import { templatePathOf } from "./path-template.policy.ts";

/*
 * A transcript path template as one seat reads it: `~` is the seat's home, `${VAR}` its launch value, and a path that
 * would leave its folder through `.` or `..` names no file.
 */

const DAEMON_HOME = "/home/daemon";
const GOOSE_HOME = "GOOSE_HOME";
/** `${GOOSE_HOME}/sessions`, written without a template literal's own placeholder. */
const GOOSE_SESSIONS = ["$", `{${GOOSE_HOME}}/sessions`].join("");

test("only a nonempty launch HOME changes tilde expansion; an absolute root is unaffected", () => {
  for (const home of ["", "/home/seat"]) {
    const context = {
      homeDir: DAEMON_HOME,
      env: Object.fromEntries([
        ["HOME", home],
        [GOOSE_HOME, "/srv/agent"],
      ]),
    };
    expect(templatePathOf("~/.claude/sessions", context)).toBe(`${home || DAEMON_HOME}/.claude/sessions`);
    expect(templatePathOf(GOOSE_SESSIONS, context)).toBe("/srv/agent/sessions");
  }
});

test("a launch value that leads out of its folder names no file", () => {
  const context = { homeDir: DAEMON_HOME, env: { [GOOSE_HOME]: "/var/../../etc" } };
  expect(templatePathOf(GOOSE_SESSIONS, context)).toBeUndefined();
});
