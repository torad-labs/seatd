import { DONE_EXAMPLES } from "./done-help.policy.ts";
import { SIGNAL_EXAMPLES } from "./signal-help.policy.ts";
import type { HelpTopic } from "./usage.policy.ts";
import { WAIT_EXAMPLES } from "./wait-help.policy.ts";

/** An example as a page shows it (`text`) and as a script runs it (`argv`, after `seatd`). */
interface HelpExample {
  readonly argv: readonly string[];
  readonly text: string;
}
/** An argument a shell takes as written; anything else is shown single-quoted. */
const PLAIN_ARGUMENT = /^[A-Za-z0-9_@%+=:,./-]+$/u;
function displayArgument(argument: string): string {
  if (PLAIN_ARGUMENT.test(argument)) {
    return argument;
  }
  return `'${argument.replaceAll("'", "'\\''")}'`;
}
function exampleTextOf(argv: readonly string[]): string {
  return `seatd ${argv.map(displayArgument).join(" ")}`;
}
/** Examples whose printed form carries a stdin redirect an argv cannot say, by example index. */
const EXAMPLE_TEXT: Partial<Record<HelpTopic, Readonly<Record<number, string>>>> = {
  spawn: {
    0: "seatd spawn < request.json",
    1: "seatd spawn --root /tmp/seatd-root < request.json",
    2: "seatd spawn --json < request.json",
  },
  respawn: {
    0: "seatd respawn < request.json",
    1: "seatd respawn --root /tmp/seatd-root < request.json",
    2: "seatd respawn --json < request.json",
  },
  legacy: {
    0: "seatd legacy < request.json",
    1: "seatd legacy --root /tmp/seatd-root < request.json",
    2: "seatd legacy --json < request.json",
  },
  signalChannel: { 1: "seatd signal-channel < request.json" },
  screenState: { 1: "seatd screen-state --provider claude < frame.txt" },
};
/** Each topic has three examples, tested as argv against the same parser used at the terminal. */
const EXAMPLES: Readonly<Record<HelpTopic, readonly (readonly string[])[]>> = {
  declare: [
    ["declare", "demo", "--provider", "bash"],
    ["declare", "agent", "--provider", "claude", "--work-dir", "/tmp/work", "--if-absent"],
    ["declare", "demo", "--provider", "bash", "--json"],
  ],
  undeclare: [
    ["undeclare", "demo"],
    ["undeclare", "demo", "--root", "/tmp/seatd-root"],
    ["undeclare", "demo", "--json"],
  ],
  start: [
    ["start", "demo", "--provider", "bash", "--work-dir", "."],
    ["start", "demo", "--provider", "bash", "--work-dir", ".", "--attach"],
    ["start", "demo", "--json"],
  ],
  stop: [
    ["stop", "demo"],
    ["stop", "demo", "--episode-label", "run-7"],
    ["stop", "demo", "--json"],
  ],
  rename: [
    ["rename", "demo", "builder"],
    ["rename", "demo", "builder", "--root", "/tmp/seatd-root"],
    ["rename", "demo", "builder", "--json"],
  ],
  fleet: [
    ["fleet", "attention"],
    ["fleet", "assign", "build", "worker", "release", "ci", "--budget-tokens", "5000"],
    ["fleet", "watch", "--follow", "--json"],
  ],
  isolate: [
    ["isolate", "launch", "demo", "--mode", "ephemeral", "--", "pwd"],
    ["isolate", "status", "demo", "--json"],
    ["isolate", "reconcile"],
  ],
  attemptLeases: [
    ["attempt-leases", "inspect"],
    ["attempt-leases", "events", "--limit", "16", "--jsonl"],
    ["attempt-leases", "inspect", "--environment-id", "00000000-0000-4000-8000-000000000003", "--json"],
  ],
  taskSignals: [
    ["task-signals", "demo", "enable", "487d29fc-3979-4022-926b-ba35cc9ca1c4", "worker", "--extended"],
    ["task-signals", "demo", "events", "5f7bb235-ea49-4dcf-b21d-cacf412e6bb5", "--jsonl"],
    ["task-signals", "demo", "disable"],
  ],
  setModel: [
    ["set-model", "demo", "claude-opus-4-6"],
    ["set-model", "demo", "claude-antigravity--gem-4-carbon", "--root", "/tmp/seatd-root"],
    ["set-model", "demo", "claude-antigravity--gem-4-carbon", "--json"],
  ],
  answer: [
    ["answer", "demo", "--tool-use", "toolu_123", "--answers", '{"Question?":"Option A"}'],
    ["answer", "demo", "--tool-use", "toolu_123", "--answers", '{"Question?":"Option A"}', "--json"],
    ["answer", "demo", "--tool-use", "toolu_123", "--deny", "--json"],
  ],
  resize: [
    ["resize", "demo", "120x40"],
    ["resize", "demo", "80x24"],
    ["resize", "demo", "120x40", "--json"],
  ],
  resume: [
    ["resume", "agent"],
    ["resume", "agent", "--session", "abc123"],
    ["resume", "agent", "--json"],
  ],
  restart: [
    ["restart", "agent"],
    ["restart", "agent", "--session", "abc123"],
    ["restart", "agent", "--json"],
  ],
  bypassOnFirstLaunch: [
    ["bypass-on-first-launch", "abc123"],
    ["bypass-on-first-launch", "abc123", "--root", "/tmp/seatd-root"],
    ["bypass-on-first-launch", "abc123", "--json"],
  ],
  recover: [["recover"], ["recover", "--root", "/tmp/seatd-root"], ["recover", "--json"]],
  spawn: [["spawn"], ["spawn", "--root", "/tmp/seatd-root"], ["spawn", "--json"]],
  respawn: [["respawn"], ["respawn", "--root", "/tmp/seatd-root"], ["respawn", "--json"]],
  logOutput: [
    ["log-output", "demo", "/tmp/demo.log"],
    ["log-output", "demo", "/tmp/demo.log", "--max-bytes", "1048576"],
    ["log-output", "demo", "/tmp/demo.log", "--json"],
  ],
  waitFor: [
    ["wait-for", "build-done"],
    ["wait-for", "build-done", "--timeout", "30s"],
    ["wait-for", "build-done", "--json"],
  ],
  signalChannel: [
    ["signal-channel", "build-done"],
    ["signal-channel"],
    ["signal-channel", "build-done", "--json"],
  ],
  legacy: [["legacy"], ["legacy", "--root", "/tmp/seatd-root"], ["legacy", "--json"]],
  list: [["list"], ["list", "--by", "group"], ["list", "--json"]],
  top: [["top"], ["top", "--by", "none"], ["top", "--by", "group", "--interval", "5"]],
  attach: [
    ["attach", "demo"],
    ["attach", "demo", "--read-only"],
    ["attach", "demo", "--safe"],
  ],
  sendMessage: [
    ["send-message", "agent", "please", "run", "the", "tests"],
    ["send-message", "agent", "--wait", "please", "run", "the", "tests"],
    ["--json", "send-message", "agent", "please", "run", "the", "tests"],
  ],
  deliveryStatus: [
    ["delivery-status", "msg-123"],
    ["delivery-status", "msg-123", "--root", "/tmp/seatd-root"],
    ["delivery-status", "msg-123", "--json"],
  ],
  status: [
    ["status", "demo"],
    ["status", "demo", "--root", "/tmp/seatd-root"],
    ["status", "demo", "--json"],
  ],
  seatInfo: [
    ["seat-info", "demo"],
    ["seat-info", "demo", "--root", "/tmp/seatd-root"],
    ["seat-info", "demo", "--json"],
  ],
  seatProcessCheck: [
    ["seat-process-check", "demo", "4242", "987654"],
    ["seat-process-check", "demo", "4242", "987654", "--root", "/tmp/seatd-root"],
    ["seat-process-check", "demo", "4242", "987654", "--json"],
  ],
  readStyledScreen: [
    ["read-styled-screen", "demo"],
    ["read-styled-screen", "demo", "--root", "/tmp/seatd-root"],
    ["read-styled-screen", "demo", "--json"],
  ],
  screenState: [
    ["screen-state", "--seat", "agent"],
    ["screen-state", "--provider", "claude"],
    ["screen-state", "--seat", "agent", "--json"],
  ],
  sessionInspect: [
    ["session-inspect", "agent"],
    ["session-inspect", "agent", "--root", "/tmp/seatd-root"],
    ["session-inspect", "agent", "--json"],
  ],
  sessionBind: [
    ["session-bind", "agent", "abc123", "sel-1"],
    ["session-bind", "agent", "abc123", "sel-1", "--root", "/tmp/seatd-root"],
    ["session-bind", "agent", "abc123", "sel-1", "--json"],
  ],
  sessionClear: [
    ["session-clear", "agent", "sel-1"],
    ["session-clear", "agent", "sel-1", "--root", "/tmp/seatd-root"],
    ["session-clear", "agent", "sel-1", "--json"],
  ],
  resolve: [
    ["resolve", "--seat", "agent"],
    ["resolve", "--session", "abc123"],
    ["resolve", "--seat", "agent", "--json"],
  ],
  readScreen: [
    ["read-screen", "demo"],
    ["read-screen", "demo", "--since", "a1b2c3"],
    ["read-screen", "demo", "--json"],
  ],
  capture: [
    ["capture", "demo"],
    ["capture", "demo", "--lines", "200"],
    ["capture", "demo", "--json"],
  ],
  subscribe: [
    ["subscribe", "demo", "--silent-for", "10m"],
    ["subscribe", "--group", "workers", "--events", "spawned,exit", "--json"],
    ["subscribe", "--all", "--until-stdin-closes", "--json"],
  ],
  ...WAIT_EXAMPLES,
  sendKey: [
    ["send-key", "demo", "Enter"],
    ["send-key", "demo", "y"],
    ["send-key", "demo", "Enter", "--json"],
  ],
  sendKeys: [
    ["send-keys", "demo", "Escape"],
    ["send-keys", "demo", "Down", "Enter"],
    ["--json", "send-keys", "demo", "Escape"],
  ],
  type: [
    ["type", "demo", "echo hello"],
    ["type", "demo", "--enter", "echo hello"],
    ["--json", "type", "demo", "--enter", "echo hello"],
  ],
  interrupt: [
    ["interrupt", "demo"],
    ["interrupt", "demo", "--root", "/tmp/seatd-root"],
    ["interrupt", "demo", "--json"],
  ],
  signal: SIGNAL_EXAMPLES,
  submitDraft: [
    ["submit-draft", "agent"],
    ["submit-draft", "agent", "--draft", "1234abcd1234abcd"],
    ["submit-draft", "agent", "--json"],
  ],
  groupSet: [
    ["group-set", "team", "--memory-high", "8G"],
    ["group-set", "team", "--cpu-quota", "400%", "--tasks-max", "512"],
    ["group-set", "team", "--memory-high", "none", "--json"],
  ],
  groupStatus: [
    ["group-status", "team"],
    ["group-status", "team", "--root", "/tmp/seatd-root"],
    ["group-status", "team", "--json"],
  ],
  seatUsage: [["seat-usage"], ["seat-usage", "demo", "builder"], ["seat-usage", "demo", "--json"]],
  activityHistory: [
    ["activity-history", "demo"],
    ["activity-history", "demo", "--since", "30"],
    ["activity-history", "demo", "--json"],
  ],
  ...DONE_EXAMPLES,
  whoami: [["whoami"], ["whoami", "--root", "/tmp/seatd-root"], ["whoami", "--json"]],
  doctor: [["doctor"], ["doctor", "--root", "/tmp/seatd-root"], ["doctor", "--json"]],
  version: [["version"], ["version", "--root", "/tmp/seatd-root"], ["version", "--json"]],
  upgrade: [["upgrade", "--check", "--json"], ["upgrade"], ["upgrade", "--rollback"]],
  workspace: [
    ["workspace", "create", "main", "demo"],
    ["workspace", "attach", "main", "--read-only"],
    ["workspace", "list", "--json"],
  ],
  inbox: [
    ["inbox", "send", "agent", "please run the tests"],
    ["inbox", "send", "agent", "--wait", "please run the tests"],
    ["inbox", "pending", "agent", "--json"],
  ],
};
/**
 * The four lines that take a first-time reader to a working shell seat and back out of it. The seat
 * is not declared yet, so the start names both --provider and --work-dir, as the daemon requires.
 */
const QUICK_START: readonly (readonly string[])[] = [
  ["start", "demo", "--provider", "bash", "--work-dir", "."],
  ["type", "demo", "--enter", "echo hello"],
  ["read-screen", "demo"],
  ["stop", "demo"],
];
/** A topic's three examples, each as the argv to run and the line to copy. */
function examplesOf(topic: HelpTopic): readonly HelpExample[] {
  return EXAMPLES[topic].map(
    (argv, index): HelpExample => ({
      argv,
      text: EXAMPLE_TEXT[topic]?.[index] ?? exampleTextOf(argv),
    }),
  );
}
/** The first-seat quick start the top-level page shows, each line as the argv to run and the line to copy. */
function quickStartExamples(): readonly HelpExample[] {
  return QUICK_START.map((argv): HelpExample => ({ argv, text: exampleTextOf(argv) }));
}

export type { HelpExample };
export { displayArgument, examplesOf, quickStartExamples };
