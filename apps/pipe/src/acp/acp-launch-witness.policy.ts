import type { JsonRecord } from "./acp.types.ts";
import { numberField, recordField, stringField, wireObject } from "./acp-json.policy.ts";

/*
 * How a command `agy` launches is tied to the `run_command` call that launched it, so a Desktop `stop_task` signals
 * that call's own process and never a neighbour running the same command. `agy` tells nobody which process a call
 * became, but two things it does say meet at the launch (measured with agy 1.5.22, December 2, 2026): its PreToolUse
 * hook is given the call's id (the ACP `toolCallId`), its step and the conversation's id before the launch, and the
 * shell it then starts carries that conversation's id in `ANTIGRAVITY_CONVERSATION_ID`. A command `agy` leaves
 * running becomes its task `<conversation>/task-<step>`, so the hook knows both names Desktop may stop it by: the
 * call, while the command is in the foreground, and that task. One conversation runs a call's hook and launch before
 * its next call's hook, so the hook leaves the names and the command under the conversation's name, and a shim
 * standing in for the shell on `agy`'s PATH takes them when its own command is that command, writes its pid under
 * each name and becomes the real shell (`exec` keeps the pid). The same hook refuses `agy`'s native `schedule`,
 * which nothing outside `agy` can cancel, when the session runs schedules itself.
 */

const RUN_COMMAND = "run_command";
const NATIVE_SCHEDULE = "schedule";
const HOOK_MATCHER = `^(${NATIVE_SCHEDULE}|${RUN_COMMAND})$`;
/** `agy` fails a call whose hook outlives this; the hook only writes two small files. */
const HOOK_TIMEOUT_SECONDS = 30;
/** What may name a file here: a conversation's or a call's id as `agy` writes them. */
const SAFE_NAME = /^[\w-]{1,128}$/u;
/** The task `agy` makes of a command it leaves running: its conversation and the step of the call. */
const NATIVE_TASK = /^(?<conversation>[\w-]+)\/task-(?<step>\d+)$/u;
const SCHEDULE_REFUSAL =
  "This session's schedules are run by Seatd, so that each one can be stopped on its own. Call the `schedule` tool " +
  "of the `seatd_owned_schedules` MCP server instead, with `prompt` and exactly one of `delaySeconds` or `cron`; its " +
  "`list_schedules` and `cancel_schedule` tools list and cancel them.";

/** The shells `agy` may run a command in; each found on PATH gets a shim. */
const WITNESSED_SHELLS: readonly string[] = ["bash", "sh", "zsh"];

interface LaunchAnnouncement {
  readonly conversationId: string;
  /** What a stop may look the launch up by (`launchNameOfTask`). */
  readonly names: readonly string[];
  readonly command: string;
}

type LaunchHookVerdict =
  | { readonly kind: "deny"; readonly reason: string }
  | { readonly kind: "allow"; readonly announcement: LaunchAnnouncement | undefined };

/** What the hook answers a tool call `agy` is about to run, and the launch it announces for a command. */
function launchHookVerdictOf(
  input: JsonRecord | undefined,
  options: { readonly isScheduleDenied: boolean },
): LaunchHookVerdict {
  const call = recordField(input, "toolCall");
  const name = stringField(call, "name");
  if (name === NATIVE_SCHEDULE && options.isScheduleDenied) {
    return { kind: "deny", reason: SCHEDULE_REFUSAL };
  }
  const callId = stringField(call, "id");
  const conversationId = stringField(input, "conversationId");
  const command = stringField(recordField(call, "args"), "CommandLine");
  if (
    name !== RUN_COMMAND ||
    callId === undefined ||
    conversationId === undefined ||
    command === undefined ||
    !SAFE_NAME.test(callId) ||
    !SAFE_NAME.test(conversationId)
  ) {
    return { kind: "allow", announcement: undefined };
  }
  const names = [callId];
  const step = numberField(input, "stepIdx");
  if (step !== undefined && Number.isSafeInteger(step) && step >= 0) {
    names.push(`${conversationId}-task-${step}`);
  }
  return { kind: "allow", announcement: { conversationId, names, command } };
}

/** The name a task's launch is recorded under: a call's own id, or the task `agy` made of the call. */
function launchNameOfTask(taskId: string): string | undefined {
  if (SAFE_NAME.test(taskId)) {
    return taskId;
  }
  const task = NATIVE_TASK.exec(taskId)?.groups;
  if (task === undefined) {
    return undefined;
  }
  const name = `${task.conversation}-task-${task.step}`;
  if (SAFE_NAME.test(name)) {
    return name;
  }
  return undefined;
}

/** The hook's answer on stdout, as `agy` reads it. */
function launchHookReplyOf(verdict: LaunchHookVerdict): JsonRecord {
  if (verdict.kind === "deny") {
    return { decision: "deny", reason: verdict.reason };
  }
  return { decision: "allow" };
}

/** One shell word that reads back as `text`. */
function shellWord(text: string): string {
  return `'${text.replaceAll("'", "'\\''")}'`;
}

/** `<dir>/.agents/hooks.json`: `agy` runs `hookArgv` before each schedule and command of a session given `<dir>`. */
function launchHooksFileOf(hookArgv: readonly string[]): JsonRecord {
  const hook = { type: "command", command: hookArgv.map(shellWord).join(" "), timeout: HOOK_TIMEOUT_SECONDS };
  return wireObject([
    ["seatd-pipe", wireObject([["PreToolUse", [{ matcher: HOOK_MATCHER, hooks: [hook] }]]])],
  ]);
}

/**
 * The shim `<dir>/bin/<shell>`: takes itself off PATH, so nothing the command starts meets it; when it is the launch
 * its conversation's last call announced, records its pid under each of that call's names; and becomes `realShell`
 * either way.
 */
function launchShimOf(options: { readonly dir: string; readonly realShell: string }): string {
  return `#!/bin/sh
# Written by seatd-pipe: records which process a Gemini run_command call launched, then becomes the real shell.
d=${shellWord(options.dir)}
p=":$PATH:"
while :; do
  case $p in
    *":$d/bin:"*) p="\${p%%":$d/bin:"*}:\${p#*":$d/bin:"}" ;;
    *) break ;;
  esac
done
p=\${p#:}
PATH=\${p%:}
k=\${ANTIGRAVITY_CONVERSATION_ID-}
case $k in '' | *[!A-Za-z0-9_-]*) k= ;; esac
if [ -n "$k" ] && [ "$#" -eq 2 ] && [ "$1" = -c ] && [ -r "$d/calls/$k.id" ] &&
  [ "$(cat "$d/calls/$k.cmd"; echo x)" = "\${2}x" ]; then
  while IFS= read -r id; do
    case $id in
      '' | *[!A-Za-z0-9_-]*) ;;
      *) printf '%s\\n' "$$" > "$d/launches/$id" ;;
    esac
  done < "$d/calls/$k.id"
  rm -f "$d/calls/$k.id" "$d/calls/$k.cmd"
fi
exec ${shellWord(options.realShell)} "$@"
`;
}

const RECORDED_PID = /^[1-9]\d*$/u;

/** The pid the shim wrote under a call's id; none when it is not one whole record. */
function witnessedPidOf(text: string): number | undefined {
  const pid = Number(text.trim());
  if (!(RECORDED_PID.test(text.trim()) && Number.isSafeInteger(pid)) || pid <= 1) {
    return undefined;
  }
  return pid;
}

export type { LaunchAnnouncement, LaunchHookVerdict };
export {
  launchHookReplyOf,
  launchHooksFileOf,
  launchHookVerdictOf,
  launchNameOfTask,
  launchShimOf,
  WITNESSED_SHELLS,
  witnessedPidOf,
};
