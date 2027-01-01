const NO_FLAGS: readonly string[] = [];

const DECLARATION_FLAGS = [
  "--provider",
  "--work-dir",
  "--model",
  "--effort",
  "--group",
  "--work",
  "--env",
] as const;

/** Each cap `groupSet` takes, by its flag, and the cap's name on the wire. */
const GROUP_CAP_FLAGS: Readonly<Record<string, string>> = {
  "--memory-high": "memoryHigh",
  "--memory-max": "memoryMax",
  "--cpu-quota": "cpuQuota",
  "--tasks-max": "tasksMax",
  "--cpu-weight": "cpuWeight",
  "--io-weight": "ioWeight",
};

/** A command's spec: what the parts leave out is nothing required, no flags and no tail. */
function spec(parts: Partial<CommandSpec>): CommandSpec {
  return {
    operands: [],
    isVariadic: false,
    isOperandList: false,
    valueFlags: NO_FLAGS,
    repeatableValueFlags: NO_FLAGS,
    switchFlags: NO_FLAGS,
    tail: "none",
    ...parts,
  };
}

const SPEC_TABLE = {
  declare: spec({
    operands: ["seat"],
    valueFlags: [...DECLARATION_FLAGS, "--harness-session", "--endpoint"],
    repeatableValueFlags: ["--env"],
    switchFlags: ["--if-absent", "--clear-work"],
    tail: "extraArgs",
  }),
  undeclare: spec({ operands: ["seat"] }),
  start: spec({
    operands: ["seat"],
    valueFlags: [...DECLARATION_FLAGS, "--session"],
    repeatableValueFlags: ["--env"],
    switchFlags: ["--attach", "--raw", "--safe", "--read-only", "--clear-work"],
    tail: "extraArgs",
  }),
  stop: spec({ operands: ["seat"], valueFlags: ["--episode-label"] }),
  rename: spec({ operands: ["seat", "to"] }),
  fleet: spec({
    isOperandList: true,
    valueFlags: ["--parent", "--depends-on", "--budget-tokens", "--repo", "--check"],
    repeatableValueFlags: ["--repo"],
    switchFlags: ["--follow", "--diff"],
  }),
  isolate: spec({
    operands: ["subcommand"],
    isOperandList: true,
    valueFlags: ["--mode", "--profile", "--env", "--cols", "--rows", "--label", "--resource"],
    repeatableValueFlags: ["--env"],
    switchFlags: ["--remain-on-exit"],
    tail: "extraArgs",
  }),
  attemptLeases: spec({
    operands: ["operation"],
    valueFlags: [
      "--seat",
      "--run-id",
      "--episode-id",
      "--environment-id",
      "--lease-id",
      "--generation",
      "--fence",
      "--ttl-ms",
      "--request-id",
      "--after-seq",
      "--cursor",
      "--limit",
      "--timeout-ms",
    ],
    switchFlags: ["--jsonl"],
  }),
  taskSignals: spec({
    operands: ["seat", "action"],
    isOperandList: true,
    valueFlags: ["--timeout"],
    switchFlags: ["--jsonl", "--extended"],
  }),
  setModel: spec({ operands: ["seat", "model"] }),
  setEffort: spec({ operands: ["seat", "effort"] }),
  answer: spec({
    operands: ["seat"],
    valueFlags: [
      "--tool-use",
      "--tool-use-id",
      "--answers",
      "--annotations",
      "--message",
      "--request",
      "--fingerprint",
    ],
    switchFlags: ["--deny", "--allow"],
  }),
  resize: spec({ operands: ["seat", "size"] }),
  resume: spec({ operands: ["seat"], valueFlags: ["--session"] }),
  restart: spec({ operands: ["seat"], valueFlags: ["--session"] }),
  bypassOnFirstLaunch: spec({ operands: ["sessionId"] }),
  recover: spec({}),
  spawn: spec({
    valueFlags: ["--kind", "--tag"],
    repeatableValueFlags: ["--tag"],
    switchFlags: ["--ephemeral"],
  }),
  respawn: spec({}),
  logOutput: spec({ isOperandList: true, valueFlags: ["--max-bytes"], switchFlags: ["--off"] }),
  waitFor: spec({ isOperandList: true, valueFlags: ["--timeout"] }),
  signalChannel: spec({ isOperandList: true }),
  legacy: spec({}),
  list: spec({ valueFlags: ["--by", "--kind"], switchFlags: ["--exclude-ephemeral"] }),
  top: spec({ valueFlags: ["--by", "--interval"] }),
  attach: spec({ operands: ["seat"], switchFlags: ["--raw", "--safe", "--unsafe-raw", "--read-only"] }),
  sendMessage: spec({
    operands: ["seat"],
    isVariadic: true,
    valueFlags: ["--delivery", "--idempotency-key", "--work-id"],
    switchFlags: ["--wait", "--verbatim"],
    tail: "words",
  }),
  deliveryStatus: spec({ operands: ["messageId"] }),
  withdrawMessage: spec({ operands: ["messageId"] }),
  status: spec({ operands: ["seat"] }),
  seatInfo: spec({ operands: ["seat"] }),
  seatProcessCheck: spec({ operands: ["seat", "pid", "procStart"] }),
  readStyledScreen: spec({ operands: ["seat"] }),
  screenState: spec({ valueFlags: ["--seat", "--provider"] }),
  sessionInspect: spec({ operands: ["seat"] }),
  sessionBind: spec({ operands: ["seat", "sessionId", "selection"] }),
  sessionClear: spec({ operands: ["seat", "selection"] }),
  resolve: spec({ valueFlags: ["--seat", "--desktop", "--session"] }),
  readScreen: spec({ operands: ["seat"], valueFlags: ["--since"] }),
  capture: spec({ operands: ["seat"], valueFlags: ["--lines"] }),
  // `subscribe <seat>`, `--group <group>`, `--all` or `--memory-below <size>`: the target is checked by the command.
  subscribe: spec({
    isOperandList: true,
    valueFlags: [
      "--group",
      "--silent-for",
      "--events",
      "--requester",
      "--memory-below",
      "--memory-recovered",
    ],
    switchFlags: ["--all", "--until-stdin-closes", "--assessed"],
  }),
  // `wait <seat>`, or `wait --capacity` with no seat: the seat is checked by the command, not the spec.
  wait: spec({
    isOperandList: true,
    valueFlags: ["--until", "--timeout", "--silent-for"],
    switchFlags: ["--capacity"],
  }),
  sendKey: spec({ operands: ["seat", "key"] }),
  sendKeys: spec({ operands: ["seat"], isVariadic: true }),
  type: spec({ operands: ["seat"], isVariadic: true, switchFlags: ["--paste", "--enter"], tail: "words" }),
  interrupt: spec({ operands: ["seat"] }),
  signal: spec({ operands: ["seat", "signal"] }),
  submitDraft: spec({ operands: ["seat"], valueFlags: ["--draft"] }),
  groupSet: spec({ operands: ["group"], valueFlags: Object.keys(GROUP_CAP_FLAGS) }),
  groupStatus: spec({ operands: ["group"] }),
  seatUsage: spec({ isOperandList: true }),
  activityHistory: spec({ isOperandList: true, valueFlags: ["--since"] }),
  done: spec({ isVariadic: true, valueFlags: ["--result-file", "--work-id"], tail: "words" }),
  result: spec({ operands: ["seat"], valueFlags: ["--episode"] }),
  // One managed-session request, a JSON object on stdin.
  managed: spec({ switchFlags: ["--wait-ready", "--wait-settled"] }),
  whoami: spec({}),
  doctor: spec({}),
  version: spec({}),
  upgrade: spec({
    valueFlags: ["--to"],
    switchFlags: ["--check", "--rollback", "--abandon-legacy-workflows"],
  }),
};

type CommandName = keyof typeof SPEC_TABLE;

function isCommandName(word: string | undefined): word is CommandName {
  return word !== undefined && Object.hasOwn(SPEC_TABLE, word);
}

/** What a command takes beyond the global options. */
export interface CommandSpec {
  /** The operands that must be present, in order. */
  readonly operands: readonly string[];
  /** True when operands beyond those are the message's words. */
  readonly isVariadic: boolean;
  /** True when operands beyond those are more of one kind, such as seat names, with the flags read wherever they sit. */
  readonly isOperandList: boolean;
  readonly valueFlags: readonly string[];
  /** Value flags whose occurrences are collected in order instead of refused as duplicates. */
  readonly repeatableValueFlags: readonly string[];
  readonly switchFlags: readonly string[];
  /** What follows a bare `--`: nothing is allowed, extra arguments for the provider, or message words. */
  readonly tail: "none" | "extraArgs" | "words";
}

/** A flag is `--name`; a lone `-` and single-dash words are operands, so `-` can mean standard input. */
export function isFlagToken(token: string): boolean {
  return token.startsWith("--") && token.length > 2;
}

/** What each `seatd <command>` takes, by the command's name. */
export const COMMAND_SPECS: Readonly<Record<CommandName, CommandSpec>> = SPEC_TABLE;

export type { CommandName };
export { GROUP_CAP_FLAGS, isCommandName };
