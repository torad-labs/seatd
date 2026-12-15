import type { CommandName } from "./command-spec.policy.ts";
import { EXIT_CODE } from "./exit-codes.policy.ts";
import { HELP_GROUPS, type HelpTopic } from "./usage.policy.ts";

/*
 * The words of the help system that are not the synopses: the one-line summary the top-level page
 * carries for every topic, the notes that keep confusable commands apart, and each command's
 * relevant exit codes and form of standard output. The examples and the first-seat quick start are
 * in help-examples.policy.ts.
 */

/** What `seatd` does, alongside the top-level synopsis. */
const PROGRAM_TAGLINE = "run programs in named terminals (seats)";

/** The sibling binaries and the holder then daemon start order, on one line of the top-level page. */
const SIBLINGS_LINE =
  "Binaries: seatd-holder, then seatd-daemon, serve; seat, seatd-attach, seatd-send, seatd-pipe connect.";

/** The last two lines of the top-level page. */
const HELP_FOOTER_LINES: readonly string[] = [
  "Run 'seatd help <command>' for flags and examples.",
  "Learn more: docs/architecture.md",
];

/** The programs beside `seatd` itself, and what each one is for. */
const SIBLING_BINARIES: readonly (readonly [name: string, role: string])[] = [
  ["seat", "launch a command as a seat and attach to it"],
  ["seatd-attach", "attach-only client for one seat"],
  ["seatd-send", "send text to a seat"],
  ["seatd-pipe", "run a program as a pipe seat"],
  ["seatd-daemon", "the daemon that runs the seats"],
  ["seatd-holder", "holds the seats' terminals across daemon restarts; start it before the daemon"],
];

/** One short line per topic for the top-level page: what it does, with no syntax in it. */
const SHORT_SUMMARIES: Readonly<Record<HelpTopic, string>> = {
  declare: "store a seat's declaration",
  undeclare: "delete a seat's declaration",
  start: "start a seat from its declaration",
  stop: "kill a seat",
  rename: "rename a seat",
  fleet: "track local work and decisions",
  attemptLeases: "lease isolated environments (host only)",
  taskSignals: "opt in to local task events",
  setModel: "switch a pipe seat's model",
  answer: "answer a pending question prompt",
  resize: "set a seat's terminal size",
  resume: "restart a seat in its session",
  restart: "stop, then resume a seat",
  bypassOnFirstLaunch: "bypass permissions on first launch",
  recover: "restart every declared seat",
  spawn: "launch a seat from JSON on stdin",
  respawn: "replace a seat from JSON on stdin",
  logOutput: "append a seat's output to a file",
  waitFor: "wait for a named channel",
  signalChannel: "signal a named channel",
  legacy: "tmux compatibility from JSON",
  list: "list the live seats",
  top: "live view of all seats",
  attach: "attach to a seat's terminal",
  sendMessage: "queue a message for a seat",
  deliveryStatus: "where a queued message stands",
  status: "what the daemon sees of a seat",
  seatInfo: "a seat's process and viewers",
  seatProcessCheck: "check a PID belongs to a seat",
  readStyledScreen: "a seat's screen with styles",
  screenState: "judge a screen snapshot",
  sessionInspect: "inspect session candidates",
  sessionBind: "bind an inspected session",
  sessionClear: "clear a session binding",
  resolve: "find the seat running a session",
  readScreen: "print a seat's current screen",
  capture: "print scrollback and screen text",
  subscribe: "print a seat's events as they come",
  wait: "block until a seat is idle or done",
  sendKey: "type one key, then Enter",
  sendKeys: "type keys in order",
  type: "type raw text into a seat",
  interrupt: "send Ctrl-C to a seat",
  submitDraft: "find, then submit, a seat's draft",
  groupSet: "cap a group's resource slice",
  groupStatus: "a group's usage and caps",
  seatUsage: "each seat's memory and CPU",
  activityHistory: "each seat's recent activity",
  whoami: "who your token says you are",
  doctor: "check root, token and daemon",
  version: "print version and daemon protocol",
  upgrade: "install a newer published release",
  workspace: "saved windows and panes",
  inbox: "turn-safe seat messaging",
};

/** The guidance on a command's page where it is easily confused with another, or easily misread. */
const COMMAND_NOTES: Partial<Record<CommandName, string>> = {
  fleet:
    "The host or a configured role assigns and verifies. Use short labels or references in the task record, " +
    "never prompts or credentials. Only dispatch sends TEXT to the assigned seat. " +
    "Use the attempt number after #. A seat can work, block, report or fail its own current attempt. " +
    "At budget, work, retry and dispatch need a higher budget. Usage can be partial. " +
    "Changes groups visible results by local commit. It totals changes against each first parent, " +
    "not a net diff. --diff shows up to 32 KiB per commit. Review alone only inspects. " +
    "With review --check, a passing trusted program verifies the report if the working tree " +
    "stays clean at the reported commit. Attention filters the display, not the JSON result. " +
    "Current is how a seat re-reads its own active assignment, for instance after its conversation was " +
    "compacted. It shows task, attempt, state, goal, criteria and whether the token budget is used up. " +
    "Of pendingCount unverified prerequisites, failedCount are failed or cancelled. Compare revision, " +
    "not updatedAt, for changes within the same claim. It sends nothing and wakes nothing, and no manager, " +
    "other seat or earlier run of this seat's name can read it.",
  declare:
    "--provider names what runs: a program on PATH, a path, or a harness profile such as claude. " +
    "declare only stores the declaration; start runs it.",
  start:
    "start runs the seat's declaration, storing any declaration fields you pass first. " +
    "A seat not declared yet needs both --provider and --work-dir; a declared one keeps its own. " +
    "A plain shell seat is --provider bash.",
  resume: "resume continues the session the seat's declaration records. start begins fresh.",
  attach:
    "Detach with Ctrl-A then d; SEATD_ATTACH_PREFIX changes the prefix. " +
    "--json cannot be combined with an attached terminal.",
  sendMessage:
    "The answer queued means seatd accepted the message, not that the seat got it: it can still fail at the seat. " +
    "--wait or delivery-status gives the verdict, and only confirmed is delivered. " +
    "It types only into an input it read as empty: text already there (a draft, or a message the program moved " +
    "back) is left as it is and the message waits; text still there after the wait (20 s by default) fails the " +
    "message with nothing typed. Where the program draws an input box, submit-draft shows such text and submits " +
    "it only when you say so. inbox send waits for the input instead of failing. inbox pending does not list " +
    "these messages. " +
    "For a plain shell, use type: it types raw input now, with no queue.",
  deliveryStatus:
    "queued: accepted, nothing sent yet. actuating: at the seat. actuated: its turn at the seat is over, and the " +
    "seat's transcript does not show it yet. confirmed: delivered. unverifiable: never seen in the transcript; " +
    "it may or may not have reached the seat, so read the seat's screen before sending again. failed: not delivered; the means line says so when nothing was typed, and " +
    "--json names that failure in failureKind (draft-in-input, draft-in-composer, screen-holds-text, " +
    "input-hidden, input-not-shown; null for any other).",
  type:
    "type sends raw input now, which is what a plain shell understands. " +
    "To queue a turn for an agent seat and follow its delivery, use send-message.",
  wait:
    "wait watches the seat's assessed activity (idle, waiting, working, dead), not its output. " +
    "Use subscribe for output events, or read-screen and capture for text.",
  waitFor: "wait-for waits on a channel another caller signals. To wait for a seat to go idle, use wait.",
  sendKey: "send-key types one key and then Enter. For keys with nothing after them, use send-keys.",
  sendKeys: "send-keys types the keys and nothing after them. For one key followed by Enter, use send-key.",
  submitDraft:
    "The text in the box may be someone's unfinished turn, so it goes in two steps. submit-draft <seat> only looks: " +
    "it prints the box's text, its id and the command that submits that text, and presses nothing; this is how an " +
    "agent finds out what the draft is. submit-draft <seat> --draft <id> then presses Enter at most once, and only " +
    "if, on the frame it looked at, the box was drawn, held text with that id, and no dialog had focus; other text " +
    "is DRAFT_CHANGED, printed with its own id, and nothing is pressed. The frame it looked at does not cover bytes " +
    "another writer sent that the program has not drawn yet. It never types, edits or clears text. submitted means " +
    "the box emptied after that Enter, not that the program started a turn (a busy one queues it), and not whose " +
    "text it was; SEAT_ENDED means the seat ended after it, as /exit ends its program. Each press with a matching id " +
    "is one more Enter, so after NOT_CLEARED look again rather than repeat the press. Limits: for a box scrolled " +
    "past its text's start seatd reads only the rows shown, so the id covers what is visible; the look then says " +
    "so (scrolledPastStart: true under --json), and pressing is still yours to choose. That is the one way seatd " +
    "can tell a box hides text: rows a box hides below what it shows, if any, are not read either. A draft beginning " +
    "with / is the program's own command, and if its completion menu is open Enter runs what the menu highlights; " +
    "seatd does not treat that menu as a dialog (not verified against live programs). Shell and pipe seats, and " +
    "programs whose profile names no input box, are refused with nothing sent.",
  readScreen:
    "read-screen prints the visible screen only. capture prints scrollback too; read-styled-screen keeps styles.",
  capture:
    "capture prints scrollback and the screen as plain text. read-screen prints just the visible screen.",
  spawn:
    "spawn takes a literal JSON request on stdin. For a named seat, declare then start is the simpler path.",
  screenState: "screen-state judges a frame conservatively and grants no input authority.",
  legacy: "legacy is the explicit tmux path for seats tmux still runs. New seats use declare and start.",
  top: "top draws on a terminal and prints no JSON. For scripts, list --json prints the seats.",
};

/** The form a command's standard output takes for a script: one JSON value, a stream of them, or a terminal. */
type StdoutKind = "json" | "ndjson" | "tty";

const STDOUT_OVERRIDES: Partial<Record<CommandName, StdoutKind>> = {
  subscribe: "ndjson",
  attach: "tty",
  top: "tty",
};

function stdoutKindOf(command: CommandName): StdoutKind {
  return STDOUT_OVERRIDES[command] ?? "json";
}

/** One exit code a command can end with, and what it means there. */
interface HelpExitCode {
  readonly code: number;
  readonly label: string;
}

/** Commands the daemon can answer about a seat, message or session it does not know: exit 3. */
const UNKNOWN_EXIT_COMMANDS: ReadonlySet<CommandName> = new Set([
  "undeclare",
  "stop",
  "rename",
  "fleet",
  "attemptLeases",
  "taskSignals",
  "setModel",
  "answer",
  "resize",
  "resume",
  "restart",
  "respawn",
  "logOutput",
  "sendMessage",
  "deliveryStatus",
  "status",
  "seatInfo",
  "seatProcessCheck",
  "readStyledScreen",
  "screenState",
  "sessionInspect",
  "sessionBind",
  "sessionClear",
  "resolve",
  "readScreen",
  "capture",
  "subscribe",
  "wait",
  "sendKey",
  "sendKeys",
  "type",
  "interrupt",
  "submitDraft",
  "seatUsage",
  "activityHistory",
]);

/** What exit 5 means on each command that can end with it: the outcome it waited for did not come. */
const AWAITED_FAILURE_LABELS: Partial<Record<CommandName, string>> = {
  sendMessage: "the message failed, was unverifiable or did not settle under --wait",
  wait: "the seat did not reach the states before --timeout (WAIT_TIMEOUT)",
  submitDraft:
    "the draft was not submitted, or a look found none: NOT_CLEARED or SEAT_ENDED (Enter pressed once), or no key sent: DRAFT_CHANGED, DIALOG_OPEN, INPUT_HIDDEN, NO_DRAFT",
};

/** The exit codes relevant to one command, in the words its help page prints. */
function exitCodesOf(command: CommandName): readonly HelpExitCode[] {
  if (command === "attach") {
    return [
      { code: 0, label: "detached, or the seat exited" },
      { code: 1, label: "the connection was lost or never made" },
      { code: EXIT_CODE.usage, label: "bad invocation" },
    ];
  }
  const codes: HelpExitCode[] = [
    { code: EXIT_CODE.ok, label: "ok" },
    { code: EXIT_CODE.usage, label: "bad invocation" },
  ];
  // version answers 0 even when the daemon does not.
  if (command === "version") {
    return codes;
  }
  if (command === "upgrade") {
    codes.push({
      code: EXIT_CODE.refused,
      label:
        "refused with nothing replaced; settled a change an earlier run left cut off, and stopped there; or the build was replaced but a running daemon unit does not run it",
    });
    return codes;
  }
  if (UNKNOWN_EXIT_COMMANDS.has(command)) {
    codes.push({ code: EXIT_CODE.unknown, label: "unknown seat or message" });
  }
  if (command === "doctor") {
    codes.push({ code: EXIT_CODE.refused, label: "a check failed" });
    return codes;
  }
  if (command === "recover") {
    codes.push({ code: EXIT_CODE.refused, label: "refused, daemon unreachable, or any seat failed" });
    return codes;
  }
  codes.push({ code: EXIT_CODE.refused, label: "refused or daemon unreachable" });
  const awaited = AWAITED_FAILURE_LABELS[command];
  if (awaited !== undefined) {
    codes.push({ code: EXIT_CODE.deliveryFailed, label: awaited });
  }
  return codes;
}

/** The heading the top-level page lists a topic under. */
function groupOf(topic: HelpTopic): string {
  for (const [heading, topics] of HELP_GROUPS) {
    if (topics.includes(topic)) {
      return heading;
    }
  }
  return "";
}

export type { HelpExitCode, StdoutKind };
export {
  COMMAND_NOTES,
  exitCodesOf,
  groupOf,
  HELP_FOOTER_LINES,
  PROGRAM_TAGLINE,
  SHORT_SUMMARIES,
  SIBLING_BINARIES,
  SIBLINGS_LINE,
  stdoutKindOf,
};
