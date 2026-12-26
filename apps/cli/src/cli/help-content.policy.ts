import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import type { CommandName } from "./command-spec.policy.ts";
import { DONE_SUMMARIES } from "./done-help.policy.ts";
import { SIGNAL_NOTE, SIGNAL_SUMMARY } from "./signal-help.policy.ts";
import { SUBSCRIBE_NOTE } from "./subscribe-help.policy.ts";
import { HELP_GROUPS, type HelpTopic } from "./usage.policy.ts";
import { WAIT_NOTE } from "./wait-help.policy.ts";

/*
 * The words of the help system that are not the synopses: the one-line summary the top-level page
 * carries for every topic, the notes that keep confusable commands apart, and each command's
 * relevant exit codes and form of standard output. The examples and the first-seat quick start are
 * in help-examples.policy.ts.
 */

/** What `seatd` does, alongside the top-level synopsis. */
const PROGRAM_TAGLINE = "run programs in named terminals";

/** The sibling binaries and the holder then daemon start order, on one line of the top-level page. */
const SIBLINGS_LINE =
  "Binaries: seatd-holder, then seatd-daemon; seat, seatd-attach, seatd-send, seatd-pipe, seatd-workflows.";

/** The last line of the top-level page. */
const HELP_FOOTER = "Run 'seatd help <command>' for flags and examples. See docs/architecture.md";

/** The programs beside `seatd` itself, and what each one is for. */
const SIBLING_BINARIES: readonly (readonly [name: string, role: string])[] = [
  ["seat", "launch a command as a seat and attach to it"],
  ["seatd-attach", "attach-only client for one seat"],
  ["seatd-send", "send text to a seat"],
  ["seatd-pipe", "run a program as a pipe seat"],
  ["seatd-workflows", "coordinate workflow runs beside the daemon"],
  ["seatd-daemon", "the daemon that runs the seats"],
  ["seatd-holder", "holds the seats' terminals across daemon restarts; start it before the daemon"],
];

/** One short line per topic for the top-level page: what it does, with no syntax in it. */
const SHORT_SUMMARIES: Readonly<Record<HelpTopic, string>> = {
  declare: "declare a seat",
  undeclare: "remove a declaration",
  start: "start a declared seat",
  stop: "kill a seat",
  rename: "rename a seat",
  fleet: "track local work and decisions",
  isolate: "disposable seats (host only)",
  attemptLeases: "lease environments (host only)",
  taskSignals: "opt in to local task events",
  setModel: "switch a pipe seat's model",
  setEffort: "set a pipe seat's thinking effort",
  answer: "answer a pending question",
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
  deliveryStatus: "track a queued message",
  withdrawMessage: "take back an unsent message",
  status: "show seat status",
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
  subscribe: "stream seat or memory events",
  wait: "wait for idle, exit or a free slot",
  sendKey: "type one key, then Enter",
  sendKeys: "type keys in order",
  type: "type raw text into a seat",
  interrupt: "send Ctrl-C to a seat",
  signal: SIGNAL_SUMMARY,
  submitDraft: "find, then submit, a seat's draft",
  groupSet: "cap a group's resource slice",
  groupStatus: "a group's usage and caps",
  seatUsage: "each seat's memory and CPU",
  activityHistory: "each seat's recent activity",
  ...DONE_SUMMARIES,
  whoami: "who your token says you are",
  doctor: "check root, token and daemon",
  version: "print version and daemon protocol",
  upgrade: "install a newer published release",
  workflow: "build and run workflows",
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
    "not updatedAt, for changes within the same claim. It sends nothing and wakes nothing. It answers only " +
    "this seat's own token: a manager reads the same task with list or show, and another seat or an earlier " +
    "run of this seat's name gets nothing.",
  declare:
    "--provider names what runs: a program on PATH, a path, or a harness profile such as claude. " +
    "declare only stores the declaration; start runs it.",
  start:
    "start runs the seat's declaration, storing any declaration fields you pass first. " +
    "A seat not declared yet needs both --provider and --work-dir; a declared one keeps its own. " +
    "A plain shell seat is --provider bash.",
  signal: SIGNAL_NOTE,
  resume: "resume continues the session the seat's declaration records. start begins fresh.",
  attach:
    `Detach with Ctrl-A then d; ${SEATD_VARIABLE.attachPrefix.current} changes the prefix. ` +
    "--json cannot be combined with an attached terminal.",
  sendMessage:
    "The answer queued means seatd accepted the message, not that the seat got it: it can still fail at the seat. " +
    "--wait or delivery-status gives the verdict, and only confirmed is delivered. " +
    "It types only into an input it read as empty: text already there (a draft, or a message the program moved " +
    "back) is left as it is, and the message waits for as long as it stays, as it does for an open dialog; " +
    "delivery-status says what it waits for, and withdraw-message takes it back. Where the program draws an input box, submit-draft shows such text " +
    "and submits it only when you say so. inbox pending does not list these messages. " +
    "For a plain shell, use type: it types raw input now, with no queue.",
  deliveryStatus:
    "queued: accepted, nothing sent yet. actuating: at the seat. actuated: its turn at the seat is over, and the " +
    "seat's transcript does not show it yet. confirmed: delivered. unverifiable: never seen in the transcript; " +
    "it may or may not have reached the seat, so read the seat's screen before sending again. failed: not delivered; the means line says so when nothing was sent, and " +
    "--json names that failure in failureKind (screen-holds-text, launcher-not-asking, withdrawn, and from an earlier daemon " +
    "draft-in-input, draft-in-composer, input-hidden, input-not-shown; null for any other). While nothing was sent, " +
    "waitsFor names what the message waits for (modal-held, draft-in-input, input-not-shown, launcher-busy and " +
    "others; null for its turn alone).",
  withdrawMessage:
    "Only the message's sender and the host may take it back, and only while nothing of it was sent: queued, or held " +
    "for a dialog. It then ends as failed with a reason that says it was withdrawn, and the messages behind it go on. " +
    "One being typed or handed over is waited for, and taken back if it comes back unsent. One sent already cannot be " +
    "taken back, and the refusal says so. " +
    "For a turn inbox message, use inbox cancel.",
  type:
    "type sends raw input now, which is what a plain shell understands. " +
    "To queue a turn for an agent seat and follow its delivery, use send-message.",
  subscribe: SUBSCRIBE_NOTE,
  wait: WAIT_NOTE,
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
    "capture prints scrollback and the screen as plain text. It still works after the program has exited, for as long as list shows the seat. read-screen prints just the visible screen.",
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

function groupOf(topic: HelpTopic): string {
  for (const [heading, topics] of HELP_GROUPS) {
    if (topics.includes(topic)) {
      return heading;
    }
  }
  return "";
}

export type { StdoutKind };
export {
  COMMAND_NOTES,
  groupOf,
  HELP_FOOTER,
  PROGRAM_TAGLINE,
  SHORT_SUMMARIES,
  SIBLING_BINARIES,
  SIBLINGS_LINE,
  stdoutKindOf,
};
