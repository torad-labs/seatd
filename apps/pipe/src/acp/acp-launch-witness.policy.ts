import type { JsonRecord } from "./acp.types.ts";
import { numberField, recordField, stringField, wireObject } from "./acp-json.policy.ts";
import { ARRIVAL_ANSWERS } from "./acp-launch-identity.policy.ts";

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

/**
 * A Linux translator's live executable (`/proc/<pid>/exe`) guarded by its kernel start time (`ownerStart`, field 22
 * of `/proc/<pid>/stat`), paired with the surviving on-disk command to exec once that translator has exited or its
 * pid has been reused.
 */
interface LaunchSelfRunner {
  readonly ownerPid: number;
  readonly ownerStart: string;
  readonly live: readonly string[];
  readonly fallback: readonly string[];
}

/**
 * `<dir>/.agents/self`: runs the live translator's `/proc/<ownerPid>/exe` while that very process life (verified by
 * `/proc/<ownerPid>/stat` field 22 and non-zombie state) is still running, so a live rename-over upgrade keeps using
 * the translator's own build. Once the translator exits—or if its pid is reused by an unrelated process—execs the
 * surviving on-disk command so deferred hooks and shell shims that outlive the translator still record `v1` arrivals
 * and never execute a stranger.
 */
function launchSelfRunnerOf(runner: LaunchSelfRunner): string {
  const stat = shellWord(`/proc/${runner.ownerPid}/stat`);
  const live = runner.live.map(shellWord).join(" ");
  const fallback = runner.fallback.map(shellWord).join(" ");
  return `#!/bin/sh
if [ -r ${stat} ] && IFS= read -r __seatd_st 2>/dev/null < ${stat}; then
  __seatd_r=\${__seatd_st##*') '}
  if [ "$__seatd_r" != "$__seatd_st" ]; then
    __seatd_is_owner() {
      IFS=' '
      set -f
      set -- $1
      [ "\${1-}" != Z ] && [ "\${1-}" != X ] && shift 19 2>/dev/null && [ "\${1-}" = ${shellWord(runner.ownerStart)} ]
    }
    if __seatd_is_owner "$__seatd_r"; then
      ${live} "$@"
      __seatd_rc=$?
      if [ "$__seatd_rc" -ne 126 ] && [ "$__seatd_rc" -ne 127 ]; then
        exit "$__seatd_rc"
      fi
    fi
  fi
fi
exec ${fallback} "$@"
`;
}

/** `<dir>/.agents/hooks.json`: `agy` runs `hookArgv` before each schedule and command of a session given `<dir>`. */
function launchHooksFileOf(hookArgv: readonly string[]): JsonRecord {
  const hook = { type: "command", command: hookArgv.map(shellWord).join(" "), timeout: HOOK_TIMEOUT_SECONDS };
  return wireObject([
    ["seatd-pipe", wireObject([["PreToolUse", [{ matcher: HOOK_MATCHER, hooks: [hook] }]]])],
  ]);
}

/**
 * The shim only has the arrival of the binding its own hook attached recorded, strips the comment, and execs the
 * original argv. Where its helper answers it writes no record itself: a shell cannot look at what it has opened. It
 * has the translator's own program write it (`helper`, `acp-launch-start.adapter.ts`), and passes that program its
 * own pid, its witness's folder and the invocation's token while it still runs and waits. That program reads the
 * start of the pid's life
 * from the host, in the form the host itself writes one (`acp-launch-identity.policy.ts`), and appends the arrival to
 * the record the hook made, as a private record is written. `exec` keeps the pid and its start, so what is recorded
 * is the command's shell. A stop compares such a start for equality and never by time. A shim with no helper, or
 * whose helper refused, leaves no arrival, and the command runs all the same.
 *
 * The helper is named by the path of the translator that wrote the shim, and the file at that path can be replaced
 * by a build that has no such helper while the translator still runs. The helper says in one word what it did; a
 * program that says neither word is not it. Then, and only then, the shim records its arrival as that earlier
 * build's own shim did, itself: its pid and the second, appended to the record the hook made. That is the one record
 * a shell writes here. It is read by that build's proof alone (`acp-command-stop-earlier.adapter.ts`), and never
 * where the helper answered.
 */
function launchShimOf(options: {
  readonly dir: string;
  readonly realShell: string;
  readonly scope: string;
  /** The words that run this program to record a shim's arrival; none where it cannot be run. */
  readonly helper?: readonly string[] | undefined;
}): string {
  let record = ":";
  if (options.helper !== undefined && options.helper.length > 0) {
    record = `__seatd_said=$(${options.helper.map(shellWord).join(" ")} "$$" "$__seatd_d" "$__seatd_id" </dev/null 2>/dev/null)
          case $__seatd_said in
            ${ARRIVAL_ANSWERS.recorded} | ${ARRIVAL_ANSWERS.refused}) ;;
            *)
              __seatd_file="$__seatd_d/launches/$__seatd_id"
              if [ -f "$__seatd_file" ]; then
                (now=$(/bin/date +%s) && printf '%s %s\\n' "$$" "$now" >> "$__seatd_file") </dev/null >/dev/null 2>&1
              fi ;;
          esac`;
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
          ${record}
          __seatd_body=\${2#*"$__seatd_lf"}
          shift 2
          set -- -c "$__seatd_body" "$@" ;;
      esac ;;
  esac
fi
unset __seatd_d __seatd_p __seatd_lf __seatd_mark __seatd_head __seatd_id __seatd_body __seatd_said __seatd_file
exec ${shellWord(options.realShell)} "$@"
`;
}

export type { LaunchAnnouncement, LaunchHookVerdict, LaunchSelfRunner };
export {
  launchHookReplyOf,
  launchHooksFileOf,
  launchHookVerdictOf,
  launchNameOfTask,
  launchSelfRunnerOf,
  launchShimOf,
  WITNESSED_SHELLS,
};
