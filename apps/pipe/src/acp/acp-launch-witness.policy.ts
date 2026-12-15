import type { JsonRecord } from "./acp.types.ts";
import { numberField, recordField, stringField, wireObject } from "./acp-json.policy.ts";
import { ARRIVAL_VERSION } from "./acp-launch-identity.policy.ts";

/*
 * A PreToolUse hook knows the foreground call ID and the native task's conversation/step. It attaches one fresh
 * invocation ID as a shell comment using agy's documented argument overwrite. A supported -c shell on the
 * connection's PATH removes that comment and reports its own PID and that PID's start before exec. No command text
 * or event ordering is evidence of identity. A backend ignoring the annotation runs normally and leaves Stop
 * unidentified.
 */

const RUN_COMMAND = "run_command";
const NATIVE_SCHEDULE = "schedule";
const HOOK_MATCHER = `^(${NATIVE_SCHEDULE}|${RUN_COMMAND})$`;
/** `agy` fails a call whose hook outlives this. */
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
  readonly callId: string;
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
  if (name === undefined) {
    return { kind: "deny", reason: "Launch hook could not identify the tool call." };
  }
  if (name !== RUN_COMMAND) {
    return { kind: "allow", announcement: undefined };
  }
  const callId = stringField(call, "id");
  const conversationId = stringField(input, "conversationId");
  const command = stringField(recordField(call, "args"), "CommandLine");
  if (
    callId === undefined ||
    conversationId === undefined ||
    command === undefined ||
    !SAFE_NAME.test(callId) ||
    !SAFE_NAME.test(conversationId)
  ) {
    return { kind: "deny", reason: "Launch hook could not identify the command call." };
  }
  const names = [callId];
  const step = numberField(input, "stepIdx");
  if (step !== undefined && Number.isSafeInteger(step) && step >= 0) {
    names.push(`${conversationId}/task-${step}`);
  }
  return { kind: "allow", announcement: { conversationId, callId, names, command } };
}

/** The name a task's launch is recorded under: a call's own id, or the task `agy` made of the call. */
function launchNameOfTask(taskId: string): string | undefined {
  if (SAFE_NAME.test(taskId)) {
    return taskId;
  }
  const task = NATIVE_TASK.exec(taskId)?.groups;
  if (task?.conversation !== undefined && SAFE_NAME.test(task.conversation)) {
    return taskId;
  }
  return undefined;
}

/** The hook's answer on stdout, as `agy` reads it. */
function launchHookReplyOf(
  verdict: LaunchHookVerdict,
  binding?: { readonly scope: string; readonly token: string },
): JsonRecord {
  if (verdict.kind === "deny") {
    return { decision: "deny", reason: verdict.reason };
  }
  if (binding !== undefined && verdict.announcement !== undefined) {
    // Only a non-executable comment is added. Never replace, quote, or evaluate the approved command.
    const marked = `${launchPrefix(binding.scope)}${binding.token}\n${verdict.announcement.command}`;
    return { decision: "allow", overwrite: wireObject([["CommandLine", marked]]) };
  }
  return { decision: "allow" };
}

function launchPrefix(scope: string): string {
  return `# seatd-launch ${scope} `;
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

/** Where `/proc/<pid>/stat` writes a process's start, counted from its state, the first word after its command. */
const STAT_START_WORD = 20;

/**
 * The shim only records the binding its own hook attached, strips the comment, and execs the original argv. What it
 * records is its pid and the start of that pid's life, which `exec` keeps, in the form the host itself writes one
 * (`acp-launch-identity.policy.ts`): `/proc/<pid>/stat`'s start on Linux, read by the shim; and where there is no
 * `/proc` (macOS), what the translator's own program answers when the shim asks it for the shim's start (`helper`,
 * `acp-launch-start.adapter.ts`), while the shim still runs and waits. A stop compares such a start for equality
 * and never by time. Where neither can be had, the shim records the start's second as `ps` writes it in UTC, which
 * says a launch was made and never which life of the pid it is. The line begins with the record's version, so a
 * later build never reads it as something else. A shim that cannot read its start at all records nothing, and the
 * command runs all the same.
 */
function launchShimOf(options: {
  readonly dir: string;
  readonly realShell: string;
  readonly scope: string;
  /** The words that run this program to answer a process's own start; none where it cannot be run. */
  readonly helper?: readonly string[] | undefined;
}): string {
  let askHelper = "false";
  if (options.helper !== undefined && options.helper.length > 0) {
    askHelper = `${options.helper.map(shellWord).join(" ")} "$$" 2>/dev/null`;
  }
  return `#!/bin/sh
__seatd_d=${shellWord(options.dir)}
__seatd_mark=${shellWord(launchPrefix(options.scope))}
__seatd_p=":$PATH:"
while :; do
  case $__seatd_p in
    *":$__seatd_d/bin:"*) __seatd_p="\${__seatd_p%%":$__seatd_d/bin:"*}:\${__seatd_p#*":$__seatd_d/bin:"}" ;;
    *) break ;;
  esac
done
__seatd_p=\${__seatd_p#:}
PATH=\${__seatd_p%:}
__seatd_lf='
'
if [ "\${1-}" = -c ] && [ "$#" -ge 2 ]; then
  case "$2" in
    "$__seatd_mark"*"$__seatd_lf"*)
      __seatd_head=\${2%%"$__seatd_lf"*}
      __seatd_id=\${__seatd_head#"$__seatd_mark"}
      case $__seatd_id in
        '' | *[!0-9a-f-]*) ;;
        *)
          __seatd_file="$__seatd_d/launches/$__seatd_id"
          if [ -f "$__seatd_file" ]; then
            (
              set -f
              if [ -r "/proc/$$/stat" ]; then
                IFS= read -r __seatd_stat < "/proc/$$/stat" || exit
                __seatd_close=') '
                set -- \${__seatd_stat##*"$__seatd_close"}
                [ -n "\${${STAT_START_WORD}-}" ] || exit
                __seatd_start="ticks \${${STAT_START_WORD}}"
              else
                __seatd_start=$(${askHelper}) || __seatd_start=
                if [ -z "$__seatd_start" ]; then
                  __seatd_second=$(LC_ALL=C TZ=UTC /bin/ps -o lstart= -p "$$") || exit
                  [ -n "$__seatd_second" ] || exit
                  __seatd_start="ctime $__seatd_second"
                fi
              fi
              printf '${ARRIVAL_VERSION} %s %s\\n' "$$" "$__seatd_start" >> "$__seatd_file"
            ) </dev/null >/dev/null 2>&1
          fi
          __seatd_body=\${2#*"$__seatd_lf"}
          shift 2
          set -- -c "$__seatd_body" "$@" ;;
      esac ;;
  esac
fi
unset __seatd_d __seatd_p __seatd_lf __seatd_mark __seatd_head __seatd_id __seatd_file __seatd_body
exec ${shellWord(options.realShell)} "$@"
`;
}

export type { LaunchAnnouncement, LaunchHookVerdict };
export {
  launchHookReplyOf,
  launchHooksFileOf,
  launchHookVerdictOf,
  launchNameOfTask,
  launchShimOf,
  WITNESSED_SHELLS,
};
