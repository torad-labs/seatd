import type { JsonRecord } from "./acp.types.ts";
import { numberField, recordField, stringField, wireObject } from "./acp-json.policy.ts";

/*
 * A PreToolUse hook knows the foreground call ID and the native task's conversation/step. It attaches one fresh
 * invocation ID as a shell comment using agy's documented argument overwrite. A supported -c shell on the
 * connection's PATH removes that comment and reports its own PID and that PID's start before exec. No command text
 * or event ordering is evidence of identity. A backend ignoring the annotation runs normally and leaves Stop
 * unidentified.
 */

const RUN_COMMAND = "run_command";
const NATIVE_SCHEDULE = "schedule";
/** What may name a file here: a conversation's or a call's id as `agy` writes them. */
const SAFE_NAME = /^[\w-]{1,128}$/u;
/** The task `agy` makes of a command it leaves running: its conversation and the step of the call. */
const NATIVE_TASK = /^(?<conversation>[\w-]+)\/task-(?<step>\d+)$/u;
/**
 * The task of a call that `agy` left running under a task name another call of the connection holds already: that
 * name, then `+` and the call's own id. Each call left running so owns a name, and a row, of its own.
 */
const OWNED_TASK = /^(?<task>[\w-]+\/task-\d+)\+(?<call>[\w-]{1,128})$/u;
const SCHEDULE_REFUSAL =
  "This session's schedules are run by Seatd, so that each one can be stopped on its own. Call the `schedule` tool " +
  "of the `seatd_owned_schedules` MCP server instead, with `prompt` and exactly one of `delaySeconds` or `cron`; its " +
  "`list_schedules` and `cancel_schedule` tools list and cancel them.";

/** The shells `agy` may run a command in; each found on PATH gets a shim. */
const WITNESSED_SHELLS: readonly string[] = ["bash", "sh", "zsh"];

/** What `agy` runs as its text editor on the terminal the pipe holds: a program that hands its text to the session. */
const DRAFT_EDITOR = "seatd-draft";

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
  const callId = stringField(call, "id") ?? "";
  const conversationId = stringField(input, "conversationId") ?? "";
  const command = stringField(recordField(call, "args"), "CommandLine");
  if (callId === "" || conversationId === "" || command === undefined) {
    return { kind: "deny", reason: "Launch hook could not identify the command call." };
  }
  // An id no file can be named for: the command runs unrecorded, and a Stop of it asks the person.
  if (!(SAFE_NAME.test(callId) && SAFE_NAME.test(conversationId))) {
    return { kind: "allow", announcement: undefined };
  }
  const names = [callId];
  const step = numberField(input, "stepIdx");
  if (step !== undefined && Number.isSafeInteger(step) && step >= 0) {
    names.push(`${conversationId}/task-${step}`);
  }
  return { kind: "allow", announcement: { conversationId, callId, names, command } };
}

/**
 * The name a task's launch is recorded under: a call's own id, or the task `agy` made of the call; or, for a task
 * owned beside another call's (`ownedTaskNameOf`), the name its row is recorded under.
 */
function launchNameOfTask(taskId: string): string | undefined {
  if (SAFE_NAME.test(taskId) || OWNED_TASK.test(taskId)) {
    return taskId;
  }
  const task = NATIVE_TASK.exec(taskId)?.groups;
  if (task?.conversation !== undefined && SAFE_NAME.test(task.conversation)) {
    return taskId;
  }
  return undefined;
}

/**
 * The name a call's task is owned by when `agy` left the call running under a task name another call holds already:
 * nothing when either the name or the call's id is none a record may hold.
 */
function ownedTaskNameOf(task: string, callId: string): string | undefined {
  const owned = `${task}+${callId}`;
  if (OWNED_TASK.test(owned)) {
    return owned;
  }
  return undefined;
}

/** The task name `agy` gave a task known by `name`: the name itself, or the one an owned name was made from. */
function agyTaskOf(name: string): string {
  return OWNED_TASK.exec(name)?.groups?.task ?? name;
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

/** A command of `agy`'s is edited with what the person edits with. The session's own editor is `agy`'s alone. */
function ownEditorLines(env: Readonly<Record<string, string | undefined>> | undefined): string {
  if (env === undefined) {
    return "";
  }
  const lines = ["EDITOR", "VISUAL"].map((name) => {
    const own = env[name];
    if (own === undefined) {
      return `\nunset ${name}`;
    }
    return `\n${name}=${shellWord(own)}`;
  });
  return lines.join("");
}

/** The program `agy` edits its text with, which hands the text to the session whose folder is `dir`. */
function draftEditorOf(command: readonly string[]): string {
  return `#!/bin/sh\nexec ${command.map(shellWord).join(" ")} "$1"\n`;
}

/**
 * The shim only has the arrival of the binding its own hook attached recorded, strips the comment, and execs the
 * original argv. It writes no record itself: a shell cannot look at what it has opened. It has the translator's own
 * program write it (`helper`, `acp-launch-start.adapter.ts`), and passes that program its own pid, its witness's
 * folder and the invocation's token while it still runs and waits. That program reads the start of the pid's life
 * from the host, in the form the host itself writes one (`acp-launch-identity.policy.ts`), and appends the arrival to
 * the record the hook made, as a private record is written. `exec` keeps the pid and its start, so what is recorded
 * is the command's shell. A stop compares such a start for equality and never by time. Where the helper refused, or
 * could not run, the launch has no arrival, and the command runs all the same.
 */
function launchShimOf(options: {
  readonly dir: string;
  readonly realShell: string;
  readonly scope: string;
  /** The words that run this program to record a shim's arrival. */
  readonly helper: readonly string[];
  /** The environment the person's own editor is named in, where `agy` is given another. */
  readonly editors?: Readonly<Record<string, string | undefined>> | undefined;
}): string {
  const helper = options.helper.map(shellWord).join(" ");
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
PATH=\${__seatd_p%:}${ownEditorLines(options.editors)}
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
          ${helper} "$$" "$__seatd_d" "$__seatd_id" </dev/null >/dev/null 2>&1
          __seatd_body=\${2#*"$__seatd_lf"}
          shift 2
          set -- -c "$__seatd_body" "$@" ;;
      esac ;;
  esac
fi
unset __seatd_d __seatd_p __seatd_lf __seatd_mark __seatd_head __seatd_id __seatd_body
exec ${shellWord(options.realShell)} "$@"
`;
}

export type { LaunchAnnouncement, LaunchHookVerdict };
export {
  agyTaskOf,
  DRAFT_EDITOR,
  draftEditorOf,
  launchHookReplyOf,
  launchHookVerdictOf,
  launchNameOfTask,
  launchShimOf,
  ownedTaskNameOf,
  shellWord,
  WITNESSED_SHELLS,
};
