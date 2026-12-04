import type { JsonRecord } from "./acp.types.ts";
import { numberField, recordField, stringField, wireObject } from "./acp-json.policy.ts";

/*
 * How a command `agy` launches is tied to the `run_command` call that launched it, so a Desktop `stop_task` signals
 * that call's own process and never a neighbour running the same command. `agy` tells nobody which process a call
 * became, but two things it does say meet at the launch (measured with agy 1.5.22, December 2, 2026): its PreToolUse
 * hook is given the call's id (the ACP `toolCallId`), its step and the conversation's id before the launch, and the
 * shell it then starts carries that conversation's id in `ANTIGRAVITY_CONVERSATION_ID`. A command `agy` leaves
 * running becomes its task `<conversation>/task-<step>`, so the hook knows both names Desktop may stop it by: the
 * call, while the command is in the foreground, and that task. The hook leaves the names and the command under the
 * conversation's and the call's name, and a shim standing in for the shell on `agy`'s PATH takes them when it is
 * the one launch announced with its command, writes its pid under each name and becomes the real shell (`exec`
 * keeps the pid). `agy` was measured to run a call's hook and launch before its conversation's next hook; were two
 * alike ever announced before either launched, the shim records neither (`launchShimOf`). What a call announced and
 * no shell took (a call refused or cancelled after its hook) goes when the call ends, so it never stands beside the
 * next call with the same command. The same hook refuses `agy`'s native `schedule`, which nothing outside `agy`
 * can cancel, when the session runs schedules itself.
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
  return { kind: "allow", announcement: { conversationId, callId, names, command } };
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
 * The shim `<dir>/bin/<shell>`: takes itself off PATH, so nothing the command starts meets it; when it is the one
 * launch its conversation has announced with this very command, records its pid and that call's names under each of
 * the names; and becomes `realShell` either way. Two calls of one conversation announced with the same command and
 * neither launched yet cannot be told apart, so the shim records neither and forgets both: their stops fall back to
 * the command line, which stops a shell only when it alone runs the command, and never signal the other's process.
 * What the shim says and sets stays out of the command: its errors go nowhere and its variables are unset.
 */
function launchShimOf(options: { readonly dir: string; readonly realShell: string }): string {
  return `#!/bin/sh
# Written by seatd-pipe: records which process a Gemini run_command call launched, then becomes the real shell.
__seatd_d=${shellWord(options.dir)}
__seatd_p=":$PATH:"
while :; do
  case $__seatd_p in
    *":$__seatd_d/bin:"*) __seatd_p="\${__seatd_p%%":$__seatd_d/bin:"*}:\${__seatd_p#*":$__seatd_d/bin:"}" ;;
    *) break ;;
  esac
done
__seatd_p=\${__seatd_p#:}
PATH=\${__seatd_p%:}
__seatd_k=\${ANTIGRAVITY_CONVERSATION_ID-}
case $__seatd_k in '' | *[!A-Za-z0-9_-]*) __seatd_k= ;; esac
if [ -n "$__seatd_k" ] && [ "$#" -eq 2 ] && [ "$1" = -c ]; then
  __seatd_pid=$$
  (
    __seatd_l="$__seatd_d/lock.$__seatd_k"
    __seatd_t=0
    __seatd_locked=0
    while [ "$__seatd_t" -lt 100 ]; do
      if mkdir "$__seatd_l" 2>/dev/null; then
        __seatd_locked=1
        break
      fi
      [ -d "$__seatd_d" ] || break
      __seatd_t=$((__seatd_t + 1))
      if [ "$__seatd_t" -ge 5 ]; then
        __seatd_o=$(cat "$__seatd_l/pid" 2>/dev/null)
        case $__seatd_o in
          '' | *[!0-9]*)
            if [ "$__seatd_t" -ge 50 ]; then
              rmdir "$__seatd_l" 2>/dev/null
            fi
            ;;
          *)
            if ! kill -0 "$__seatd_o" 2>/dev/null; then
              rm -f "$__seatd_l/pid" 2>/dev/null
              rmdir "$__seatd_l" 2>/dev/null
            fi
            ;;
        esac
      fi
      sleep 0.01
    done
    if [ "$__seatd_locked" -eq 1 ]; then
      trap 'rm -f "$__seatd_l/pid" 2>/dev/null; rmdir "$__seatd_l" 2>/dev/null' EXIT
      trap 'trap - EXIT INT TERM HUP; rm -f "$__seatd_l/pid" 2>/dev/null; rmdir "$__seatd_l" 2>/dev/null; exit 1' INT TERM HUP
      printf '%s\\n' "$__seatd_pid" > "$__seatd_l/pid"
      __seatd_n=0
      for __seatd_f in "$__seatd_d/calls/$__seatd_k".*.id; do
        if [ -r "$__seatd_f" ] && [ "$(cat "\${__seatd_f%.id}.cmd"; echo x)" = "\${2}x" ]; then
          __seatd_n=$((__seatd_n + 1))
          __seatd_a=$__seatd_f
        fi
      done
      if [ "$__seatd_n" -eq 1 ]; then
        while IFS= read -r __seatd_i; do
          case $__seatd_i in
            '' | *[!A-Za-z0-9_-]*) ;;
            *) { printf '%s\\n' "$__seatd_pid"; cat "$__seatd_a"; } > "$__seatd_d/launches/$__seatd_i" ;;
          esac
        done < "$__seatd_a"
        rm -f "$__seatd_a" "\${__seatd_a%.id}.cmd"
      elif [ "$__seatd_n" -gt 1 ]; then
        for __seatd_f in "$__seatd_d/calls/$__seatd_k".*.id; do
          if [ -r "$__seatd_f" ] && [ "$(cat "\${__seatd_f%.id}.cmd"; echo x)" = "\${2}x" ]; then
            rm -f "$__seatd_f" "\${__seatd_f%.id}.cmd"
          fi
        done
      fi
    fi
  ) 2>/dev/null
fi
unset __seatd_d __seatd_p __seatd_k __seatd_pid
exec ${shellWord(options.realShell)} "$@"
`;
}

const RECORDED_PID = /^[1-9]\d*$/u;

interface WitnessedLaunch {
  readonly pid: number;
  /** Every name the launch was recorded under: the call's id and the task `agy` makes of it. */
  readonly names: readonly string[];
}

/** What the shim wrote under a name: its pid, then the launch's names; none when it is not one whole record. */
function witnessedLaunchOf(text: string): WitnessedLaunch | undefined {
  const [first, ...names] = text.split("\n").filter((line) => line.length > 0);
  const pid = Number(first);
  if (first === undefined || !RECORDED_PID.test(first) || !Number.isSafeInteger(pid) || pid <= 1) {
    return undefined;
  }
  return { pid, names: names.filter((name) => SAFE_NAME.test(name)) };
}

export type { LaunchAnnouncement, LaunchHookVerdict, WitnessedLaunch };
export {
  launchHookReplyOf,
  launchHooksFileOf,
  launchHookVerdictOf,
  launchNameOfTask,
  launchShimOf,
  WITNESSED_SHELLS,
  witnessedLaunchOf,
};
