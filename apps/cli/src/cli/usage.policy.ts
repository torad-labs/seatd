import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { ATTEMPT_USAGE } from "./attempt-leases-help.policy.ts";
import { canonicalNameOf } from "./command-alias.policy.ts";
import type { CommandName } from "./command-line.policy.ts";
import { DONE_USAGE } from "./done-help.policy.ts";
import { INBOX_USAGE_LINE } from "./inbox-usage.policy.ts";
import { SIGNAL_USAGE } from "./signal-help.policy.ts";
import { WAIT_USAGE } from "./wait-help.policy.ts";
import { WORKSPACE_USAGE_LINE } from "./workspace-usage.policy.ts";

/** One line per command: its arguments, then what it does. */
const COMMAND_USAGE: Readonly<Record<CommandName, readonly [synopsis: string, summary: string]>> = {
  declare: [
    "declare <seat> --provider <p> [--if-absent] [--work-dir <dir>] [--model <m>] [--effort <e>] [--harness-session <id>] [--endpoint <url>] [--group <group>] [--work <label>|--clear-work] [--env KEY=VALUE]... [-- <extra args...>]",
    "store the seat's declaration; --if-absent refuses existing durable declarations or live seats with DECLARATION_EXISTS (exit 4); --env forwards only explicit assignments, otherwise caller exports can overwrite stored settings; --group selects its slice; --work labels the work it is part of (1-64 of a-z 0-9 . _ / -, starting with a letter or digit), kept when left out, removed by --clear-work",
  ],
  undeclare: ["undeclare <seat>", "delete the seat's declaration; a live seat keeps running"],
  rename: [
    "rename <seat> <new-name>",
    "call the seat by a new name, its harness session too (not a pipe seat's, which its caller keeps); a running seat still answers to the name its process was launched under, and a pipe seat keeps the new name when its launcher connects again or seatd restarts",
  ],
  setModel: [
    "set-model <seat> <model>",
    "switch a live pipe seat's model through its own Desktop session or, without Desktop control, its launcher",
  ],
  setEffort: [
    "set-effort <seat> <effort>",
    "set a live pipe seat's thinking effort (the level the program names, such as low, medium, high or max) through its own Desktop session or, without Desktop control, its launcher",
  ],
  answer: [
    "answer <seat> [--tool-use <id>] [--answers <json>] [--annotations <json>] [--deny] [--message <text>]",
    "answer or deny a pending AskUserQuestion prompt on a live Desktop pipe seat and close Desktop's dialog",
  ],
  resize: [
    "resize <seat> <cols>x<rows>",
    "set the seat's terminal to that many columns and rows, which every viewer then sees and the program redraws for; it changes the seat itself, not your view of it, so put it back when you are done",
  ],
  start: [
    "start <seat> [--provider <p>] [--work-dir <dir>] [--model <m>] [--effort <e>] [--group <group>] [--work <label>|--clear-work] [--session <id>] [--env KEY=VALUE]... [--attach [--raw|--safe]] [-- <extra args...>]",
    "spawn from its declaration, storing supplied fields first; use --env on every start to preserve selected head settings, otherwise caller exports can overwrite them; --session is discarded with a warning, use resume",
  ],
  stop: [
    "stop <seat> [--episode-label <label>]",
    "kill the seat; with a label, stop only that generation and refuse daemons without the guard",
  ],
  resume: ["resume <seat> [--session <id>]", "spawn the seat with its provider's resume arguments"],
  restart: [
    "restart <seat> [--session <id>]",
    "stop the seat if it is live, then spawn it with resume arguments",
  ],
  bypassOnFirstLaunch: [
    "bypass-on-first-launch <sessionId>",
    "record that the session's first matching launch runs in bypass (the launcher appends its profile's bypassArgs to its argv, --permission-mode bypassPermissions when the profile names none); the daemon holds the fact for ten minutes and forgets it once a launch matched, and a restart lapses it early",
  ],
  recover: [
    "recover",
    "spawn fresh and wake every declared seat that is not live; exit 4 when any of them failed",
  ],
  spawn: [
    "spawn [--kind <kind>] [--ephemeral] [--tag KEY=VALUE]... < request.json",
    "launch literal provider and extraArgs with JSON spawn options and optional classification flags; no token is printed",
  ],
  respawn: [
    "respawn < request.json",
    "replace a seat using JSON seat, argv and optional spawn settings; no token is printed",
  ],
  logOutput: [
    "log-output [<seat> [<path>]] [--off] [--max-bytes <bytes>] | < request.json",
    "append a seat's output to path (or stop with --off or no path); reads JSON from stdin when no arguments are given",
  ],
  waitFor: [
    "wait-for [<channel>] [--timeout <duration>] | < request.json",
    "wait for a named channel (optional timeout such as 30s or 5m); reads JSON from stdin when no arguments are given",
  ],
  signalChannel: [
    "signal-channel [<channel>] | < request.json",
    "signal a named channel and report the number of waits woken; reads JSON from stdin when no arguments are given",
  ],
  legacy: [
    "legacy < request.json",
    "explicit tmux compatibility for existing seats: JSON args, optional socket and input",
  ],
  top: [
    "top [--by <grouping>] [--interval <seconds>]",
    "a live view of the seats on the whole terminal, read again every 2 seconds; ? lists its keys",
  ],
  list: [
    "list [--by <grouping>] [--kind <kind>] [--exclude-ephemeral]",
    "the live seats as a tree, under the git repository each works in and then its work (its work label, else its branch, else its detached commit); --by groups by repo, work or group, or two of them joined by a comma, outermost first (repo,work is the default), and --by none prints one flat table; --kind filters to interactive or worker; --exclude-ephemeral omits ephemeral seats; --json prints the daemon's reply unchanged",
  ],
  attach: [
    "attach <seat> [--raw|--safe] [--read-only]",
    "view the seat's terminal; --read-only ignores input while preserving the detach chord",
  ],
  sendMessage: [
    "send-message <seat> [--verbatim] [--delivery terminal] [--wait] [--idempotency-key <key>] [<text...>|-]",
    "queue a message for the seat; --verbatim makes it the caller's own turn, pasted into the input whole and submitted, exactly as written: newlines kept, no sender stamp, never half-typed; --delivery terminal types the sender's own authoritative turn into the terminal; otherwise the current default applies; options go before the text, and text that looks like an option goes after --; text comes from stdin when none is given; --wait follows it to a verdict",
  ],
  deliveryStatus: ["delivery-status <messageId>", "where a queued message stands"],
  status: ["status <seat>", "what the daemon sees of the seat, each part naming its source"],
  seatInfo: [
    "seat-info <seat>",
    "the seat process, foreground program, viewers and retained output identity",
  ],
  seatProcessCheck: [
    "seat-process-check <seat> <pid> <procStart>",
    "bounded observation of whether one PID and its start identity belong to the seat; this grants no continuing authority",
  ],
  screenState: [
    "screen-state (--provider <p> < frame.txt | --seat <name>)",
    "conservative screen snapshot, not input authority; raw plain/ANSI stdin; ambiguous evidence is unknown",
  ],
  readStyledScreen: [
    "read-styled-screen <seat>",
    "the visible screen with terminal styles and its plain-frame hash",
  ],
  sessionInspect: [
    "session-inspect <seat>",
    "inspect writable session candidates and obtain a guarded live selection",
  ],
  sessionBind: [
    "session-bind <seat> <sessionId> <selection>",
    "bind one inspected candidate without restarting; selection comes from session-inspect",
  ],
  sessionClear: [
    "session-clear <seat> <selection>",
    "clear the live binding and return to automatic discovery",
  ],
  readScreen: ["read-screen <seat> [--since <hash>]", "the seat's current screen"],
  capture: [
    "capture <seat> [--lines <count>]",
    "plain text from scrollback and screen; latest 1000 rows by default, bounded to 128 KiB",
  ],
  subscribe: [
    "subscribe (<seat> [--silent-for <duration>] | (--group <group> | --all) [--events <kinds>] [--requester <principal>] [--assessed]) [--until-stdin-closes]",
    "print one line when the daemon accepts, then one line for each event as it comes (output, screen-hash-change, exit, diverged for a seat, and with --silent-for silent once it has printed nothing that long, with silentForMs, lastOutputAt, processCount and cpuDeltaTicks, and resumed when it prints again; spawned, activity, output, exit, diverged with seat, group, pid, io, activity and seq for --group or --all, and with --events only those kinds besides diverged, with --requester only seats that principal launched, with --assessed activity events also carry assessedActivity and one comes when it changes), until stopped; the lines name what happened and carry none of the seat's text; ends when its output is closed, and exits 4 when the connection ends; with --until-stdin-closes it also ends when its standard input ends, so a caller that hands it a pipe takes it along when the caller dies",
  ],
  ...WAIT_USAGE,
  sendKey: ["send-key <seat> <key>", "type one named key, then Enter (Enter, Escape, Up, C-c, y, ...)"],
  sendKeys: [
    "send-keys <seat> <key...>",
    "type the named keys in order, and nothing after them (Escape alone, Down Enter, C-u, ...)",
  ],
  type: [
    "type <seat> [--paste] [--enter] [<text...>|-]",
    "type the text into the seat now, as it is, with no queue and no verdict; --paste wraps it in a bracketed paste; --enter presses Enter after it; text comes from stdin when none is given",
  ],
  interrupt: ["interrupt <seat>", "type C-c into the seat, with no Enter, as a keyboard's Ctrl-C would"],
  signal: SIGNAL_USAGE,
  submitDraft: [
    "submit-draft <seat> [--draft <id>]",
    "with no --draft, print the text in the seat's input box and its id, pressing nothing; with --draft <id>, press Enter once on that same text and report whether the box cleared; nothing is typed, edited or cleared, and no key is sent when the frame it looked at showed a dialog, an empty box, no box, or other text",
  ],
  groupSet: [
    "group-set <group> [--memory-high <size>] [--memory-max <size>] [--cpu-quota <n%>] [--tasks-max <n>] [--cpu-weight <n>] [--io-weight <n>]",
    "cap the group's slice: sizes as 512M or 8G, a quota as 400% of one CPU, weights 1 to 10000; none removes a cap; caps last until reboot",
  ],
  groupStatus: [
    "group-status <group>",
    "the group's memory, CPU time, tasks and caps, and the seats in it and in the groups inside it",
  ],
  fleet: ["fleet [<action> [arguments...]]", "inspect local seats, assign tasks and review results"],
  isolate: [
    "isolate <subcommand> [name] [flags] [-- program args...]",
    "launch NAME --mode ephemeral|openshell [--profile NAME] -- PROGRAM [args...]; status [NAME | --resource ID]; reconcile [--resource ID]. Local host only. Ephemeral is for trusted commands, not a sandbox: same-UID files and network remain accessible. OpenShell requires an operator profile. Launch once per episode; no respawn. Stop a retained screen to release the name. Exit does not prove cleanup.",
  ],
  attemptLeases: ATTEMPT_USAGE,
  taskSignals: [
    "task-signals <seat> <action> [arguments...]",
    "opt one live run in to local task events, report a structured outcome, read events or disable (host only)",
  ],
  seatUsage: [
    "seat-usage [<seat>...]",
    "each seat's memory against its memoryHigh, CPU time and tasks, read from its own scope; every seat when none is named",
  ],
  activityHistory: [
    "activity-history [<seat>...] [--since <minutes>]",
    "each seat's activity over the last hour or the minutes given: a strip of a cell per minute, then each change and its time",
  ],
  ...DONE_USAGE,
  whoami: ["whoami", "who the token says you are"],
  doctor: [
    "doctor",
    "check the root, the token, the socket, the handshake, the capabilities and the harness profiles, read as the daemon reads them",
  ],
  version: ["version", "this build's version, and the daemon's protocol when it answers"],
  upgrade: [
    "upgrade [--check | --to <version> | --rollback]",
    "replace this installed seatd with the latest published release, or the version named, keeping the replaced build for --rollback; restarts seatd.service if it runs, never seatd-holder; --check only says whether a newer one exists",
  ],
  resolve: [
    "resolve [--seat <name>] [--desktop <local_id>] [--session <id>]",
    "the live seat that runs a session reference, its run and its inbox socket; a session seatd does not run is refused session-not-held (exit 3), a seat with no inbox no-inbox (exit 4), and nothing is typed anywhere",
  ],
};
export const HELP_GROUPS: readonly (readonly [heading: string, commands: readonly HelpTopic[]])[] = [
  [
    "Seats",
    [
      "declare",
      "undeclare",
      "start",
      "stop",
      "signal",
      "resume",
      "restart",
      "bypassOnFirstLaunch",
      "rename",
      "fleet",
      "isolate",
      "attemptLeases",
      "taskSignals",
      "setModel",
      "setEffort",
      "answer",
      "resize",
      "recover",
      "spawn",
      "respawn",
      "logOutput",
      "attach",
      "sessionInspect",
      "sessionBind",
      "sessionClear",
      "done",
    ],
  ],
  [
    "Inspect",
    [
      "list",
      "top",
      "seatUsage",
      "activityHistory",
      "status",
      "seatInfo",
      "seatProcessCheck",
      "screenState",
      "readScreen",
      "readStyledScreen",
      "capture",
      "subscribe",
      "wait",
      "result",
    ],
  ],
  ["Messaging", ["inbox", "resolve", "sendMessage", "deliveryStatus", "waitFor", "signalChannel"]],
  ["Keyboard", ["sendKey", "sendKeys", "type", "interrupt", "submitDraft"]],
  ["Groups and workspaces", ["groupSet", "groupStatus", "workspace"]],
  ["Setup", ["whoami", "doctor", "version", "upgrade", "legacy"]],
];
/** A command `seatd help` lists: one of the commands, or the workspace or inbox family. */
export type HelpTopic = CommandName | "workspace" | "inbox";
/** A command's synopsis, its name first, and what it does. */
export function usageLineOf(topic: HelpTopic): readonly [synopsis: string, summary: string] {
  if (topic === "workspace") {
    return WORKSPACE_USAGE_LINE;
  }
  if (topic === "inbox") {
    return INBOX_USAGE_LINE;
  }
  return COMMAND_USAGE[topic];
}
/** The usage of the whole program, as its first line says it. */
export const PROGRAM_SYNOPSIS =
  "[--remote <ssh-destination>] <command> [arguments] [--json] [--root <dir>] [--color <when>]";
/** The options every command takes, and what each does. */
export const GENERAL_OPTIONS: readonly (readonly [option: string, summary: string])[] = [
  [
    "--remote <ssh-destination>",
    "run the installed CLI through SSH; attach uses a TTY, tool commands use pipes",
  ],
  ["--json", "print {ok, command, result} or {ok:false, command, error, reason} as one JSON line"],
  [
    "--root <dir>",
    `the daemon's root folder (default: $${SEATD_VARIABLE.root.current}; else ~/.torad where a daemon has run; else $XDG_STATE_HOME/seatd, by default ~/.local/state/seatd)`,
  ],
  [
    "--color <when>",
    `auto (the default) colors a terminal unless NO_COLOR is set or TERM is dumb; always or never decide for every stream. ${SEATD_VARIABLE.ascii.current}=1, or a locale that is not UTF-8, draws boxes and marks in ASCII`,
  ],
  ["--no-color", "same as --color never"],
  ["-h, --help", "print this help"],
];
/** What every command shares besides its options: where it finds the daemon, and how far `--remote` reaches. */
export const HELP_NOTES: readonly string[] = [
  `The daemon is found at <root>/seatd.sock. The token is $${SEATD_VARIABLE.seatToken.current} when set, else <root>/host.token. The old names ${SEATD_VARIABLE.root.former.join(" and ")} and ${SEATD_VARIABLE.seatToken.former.join(" and ")} still work. Tokens are never printed.`,
  "With --remote, roots, tokens and the launch environment come from the remote host. SSH handles authentication and host keys. Example: seatd --remote user@host attach build --read-only",
];
/** The one line a bad invocation gets: the command's synopsis, and where to read more. */
export function shortUsageOf(command: CommandName | undefined): string {
  if (command === undefined) {
    return "usage: seatd [--remote <ssh-destination>] <command> [arguments] [--json] [--root <dir>]\nrun `seatd help` for the commands";
  }
  return `usage: seatd ${COMMAND_USAGE[command][0]}\nrun \`seatd help ${canonicalNameOf(command)}\` for more`;
}
