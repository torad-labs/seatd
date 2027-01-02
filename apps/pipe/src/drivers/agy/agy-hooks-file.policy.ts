import { wireObject } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";

/*
 * The `hooks.json` of a session's private folder. `agy` waits on a hook for as long as its timeout, and one may wait on
 * the person, or on a command left running.
 *
 * A hook that fails is passed over: `agy` 1.6.2 ran the command such a hook was to be asked about, whatever its own
 * permission setting. So the shell that runs the hook refuses the call itself when the hook gives no answer.
 *
 * The program at the hook's path may be replaced by an older one while the session runs, and that one lets every call
 * run without asking anybody. So an answer the session gave is marked, and the shell takes no other.
 */

const LONGEST_WAIT_SECONDS = 2_592_000;
/** Before the answer the session gave of a call. */
const ASKED_MARK = "asked ";
const UNASKED = JSON.stringify({
  decision: "deny",
  reason: "seatd could not ask whether this may run, so it was not run.",
});

/** `command` is a shell command that writes the hook's answer and succeeds, or fails; a call's is marked. */
function hooksFileOf(command: string): JsonRecord {
  const hook = { type: "command", command, timeout: LONGEST_WAIT_SECONDS };
  const asked = `said=$(${command}) || said=; case $said in '${ASKED_MARK}'*) ;; *) said='${ASKED_MARK}${UNASKED}';; esac; printf %s "\${said#'${ASKED_MARK}'}"`;
  return wireObject([
    [
      "seatd-pipe",
      wireObject([
        ["PreToolUse", [{ matcher: "*", hooks: [{ ...hook, command: asked }] }]],
        ["PreInvocation", [hook]],
        ["Stop", [hook]],
      ]),
    ],
  ]);
}

export { ASKED_MARK, hooksFileOf };
