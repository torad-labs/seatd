import { withoutSeatdOwn } from "@seatd/protocol/seatd-environment";
import { INBOX_VALUE_OPTIONS } from "../inbox/inbox-command.policy.ts";
import { SEAT_SWITCH_OPTIONS, SEAT_VALUE_OPTIONS } from "../launch/launch-options.policy.ts";
import { parseWorkspaceCommand, WORKSPACE_VALUE_OPTIONS } from "../workspace/workspace-command.policy.ts";
import type { Environment } from "./cli-environment.types.ts";
import { resolveCommandName } from "./command-alias.policy.ts";
import { parseCommandLine } from "./command-line.policy.ts";
import { COMMAND_SPECS, type CommandSpec, isCommandName, isFlagToken } from "./command-spec.policy.ts";

type RemoteProgram = "seat" | "seatd";

interface RemoteInvocation {
  readonly kind: "remote";
  readonly program: RemoteProgram;
  readonly destination: string;
  readonly argv: readonly string[];
  readonly isTty: boolean;
}

type RemoteChoice =
  | RemoteInvocation
  | { readonly kind: "local" }
  | { readonly kind: "usage"; readonly reason: string; readonly isJson: boolean };

interface IndexedWord {
  readonly index: number;
  readonly word: string;
}

interface Scan {
  destination: string | undefined;
  readonly removed: Set<number>;
  spec: CommandSpec | undefined;
  command: string | undefined;
  replacement: IndexedWord | undefined;
  /** The first word after the command: for `inbox`, its action. */
  action: string | undefined;
  operands: number;
  isJson: boolean;
  isDetached: boolean;
  isHelp: boolean;
}

/** `inbox send <seat>`: the words that come before a message's text. */
const INBOX_SEND_OPERANDS = 2;

/** Whether `word` begins a message's text, after which every word is the sender's and none is an option. */
function isFreeText(word: string, scan: Scan): boolean {
  if (isFlagToken(word)) {
    return false;
  }
  if (scan.command === "inbox") {
    return scan.action === "send" && scan.operands >= INBOX_SEND_OPERANDS;
  }
  return scan.spec?.isVariadic === true && scan.operands >= scan.spec.operands.length;
}

function hasValue(word: string, program: RemoteProgram, scan: Scan): boolean {
  if (program === "seat") {
    return SEAT_VALUE_OPTIONS.has(word);
  }
  return (
    word === "--root" ||
    word === "--color" ||
    scan.spec?.valueFlags.includes(word) === true ||
    (scan.command === "workspace" && WORKSPACE_VALUE_OPTIONS.has(word)) ||
    (scan.command === "inbox" && INBOX_VALUE_OPTIONS.has(word))
  );
}

function commandWord(token: IndexedWord, scan: Scan): void {
  const { word, index } = token;
  if (isFlagToken(word)) {
    // A flag is never the command: leave the command unread so its text stays guarded.
    return;
  }
  if (scan.command === undefined || (scan.command === "help" && scan.operands === 0)) {
    const legacy = resolveCommandName(word);
    if (legacy !== undefined && legacy !== word) {
      // The installed remote seatd may predate kebab spellings.
      scan.replacement = { index, word: legacy };
    }
    if (scan.command === undefined) {
      scan.command = legacy ?? word;
      if (isCommandName(legacy)) {
        scan.spec = COMMAND_SPECS[legacy];
      }
      return;
    }
  }
  if (scan.operands === 0) {
    scan.action = word;
  }
  scan.operands += 1;
}

function remoteAt(
  argv: readonly string[],
  index: number,
  scan: Scan,
): number | "--remote was given twice" | "--remote needs an SSH destination" {
  if (scan.destination !== undefined) {
    return "--remote was given twice";
  }
  const word = argv[index] ?? "";
  let last = index;
  let destination = word.slice("--remote=".length);
  scan.removed.add(index);
  if (word === "--remote") {
    last += 1;
    scan.removed.add(last);
    destination = argv[last] ?? "";
  }
  if (destination.length === 0 || destination.startsWith("-") || destination.includes("\u0000")) {
    return "--remote needs an SSH destination";
  }
  scan.destination = destination;
  return last;
}

function readInvocationWord(
  token: IndexedWord,
  options: { readonly program: RemoteProgram; readonly scan: Scan },
): "read" | "stop" | "value" {
  const { word } = token;
  const { program, scan } = options;
  if (hasValue(word, program, scan)) {
    return "value";
  }
  if (["--json", "--help", "-h", "--detach", "-d"].includes(word)) {
    scan.isJson ||= word === "--json";
    scan.isHelp ||= word === "--help" || word === "-h";
    scan.isDetached ||= word === "--detach" || word === "-d";
  } else if (
    program === "seatd" &&
    (word === "--no-color" || word.startsWith("--root=") || word.startsWith("--color="))
  ) {
    return "read";
  } else if (program === "seat") {
    if (!SEAT_SWITCH_OPTIONS.has(word)) {
      return "stop";
    }
  } else {
    commandWord(token, scan);
  }
  return "read";
}

function remoteArgumentAt(
  argv: readonly string[],
  index: number,
  options: { readonly program: RemoteProgram; readonly scan: Scan },
): number | string {
  const { scan } = options;
  const word = argv[index] ?? "";
  // Everything after workflow belongs to the client, including a filename spelled --remote.
  if (word === "--" || scan.command === "workflow" || scan.command === "run" || isFreeText(word, scan)) {
    return "stop";
  }
  if (word === "--remote" || word.startsWith("--remote=")) {
    return remoteAt(argv, index, scan);
  }
  const read = readInvocationWord({ word, index }, options);
  if (read === "stop") {
    return "stop";
  }
  if (read === "value") {
    return index + 1;
  }
  return index;
}

/** A remote selector is a transport option; program arguments and message bodies stay untouched. */
function takeRemote(argv: readonly string[], program: RemoteProgram, scan: Scan): string | undefined {
  for (let index = 0; index < argv.length; index += 1) {
    const read = remoteArgumentAt(argv, index, { program, scan });
    if (read === "stop") {
      break;
    }
    if (typeof read === "string") {
      return read;
    }
    index = read;
  }
  return undefined;
}

function isInteractive(
  program: RemoteProgram,
  argv: readonly string[],
  scan: Scan,
  isStdinTty: boolean,
): boolean {
  if (scan.isJson || scan.isHelp) {
    return false;
  }
  if (program === "seat") {
    return isStdinTty && !scan.isDetached;
  }
  const workspace = parseWorkspaceCommand(argv);
  if (workspace.ok && workspace.value !== undefined && "action" in workspace.value) {
    return workspace.value.action === "attach";
  }
  const parsed = parseCommandLine({ argv, cwd: "/" });
  return (
    parsed.kind === "run" &&
    (parsed.command.name === "attach" ||
      (parsed.command.name === "start" && parsed.command.attach !== undefined))
  );
}

function remoteInvocationOf(input: {
  readonly program: RemoteProgram;
  readonly argv: readonly string[];
  readonly isStdinTty: boolean;
}): RemoteChoice {
  const scan: Scan = {
    destination: undefined,
    removed: new Set(),
    spec: undefined,
    command: undefined,
    replacement: undefined,
    action: undefined,
    operands: 0,
    isJson: false,
    isDetached: false,
    isHelp: false,
  };
  const reason = takeRemote(input.argv, input.program, scan);
  if (reason !== undefined) {
    return { kind: "usage", reason, isJson: scan.isJson };
  }
  if (scan.destination === undefined) {
    return { kind: "local" };
  }
  if (scan.command === "fleet") {
    return { kind: "usage", reason: "fleet is local only", isJson: scan.isJson };
  }
  if (scan.command === "isolate") {
    return { kind: "usage", reason: "isolate is local only", isJson: scan.isJson };
  }
  if (scan.command === "attemptLeases") {
    return { kind: "usage", reason: "attempt leases are local only", isJson: scan.isJson };
  }
  if (scan.command === "taskSignals") {
    return { kind: "usage", reason: "task signals are local only", isJson: scan.isJson };
  }
  const args = [...input.argv];
  if (scan.replacement !== undefined) {
    args[scan.replacement.index] = scan.replacement.word;
  }
  const argv = args.filter((_word, index) => !scan.removed.has(index));
  if (argv.some((word) => word.includes("\u0000"))) {
    return { kind: "usage", reason: "an SSH argument contains NUL", isJson: scan.isJson };
  }
  return {
    kind: "remote",
    program: input.program,
    destination: scan.destination,
    argv,
    isTty: isInteractive(input.program, argv, scan, input.isStdinTty),
  };
}

const SSH_OUTSIDE_QUOTE = /[\\']/gu;

function escapeSshSpecial(char: string): "'\\\\'" | "'\\''" {
  if (char === "\\") {
    return "'\\\\'";
  }
  return "'\\''";
}

/**
 * OpenSSH joins command operands for the remote user's login shell (`sh`, `bash`, `zsh`, `fish`).
 * Moving both `'` (`'\''`) and `\` (`'\\'`) outside single-quoted segments in a single pass ensures
 * no `'...'` span ever contains `\` or `'`, which both POSIX shells and `fish` parse identically.
 */
function quoteSshWord(word: string): string {
  return `'${word.replace(SSH_OUTSIDE_QUOTE, escapeSshSpecial)}'`;
}

function sshCommandOf(invocation: RemoteInvocation): readonly string[] {
  const words = [invocation.program, ...invocation.argv].map(quoteSshWord);
  let tty = "-T";
  if (invocation.isTty) {
    tty = "-tt";
  }
  return ["ssh", tty, "--", invocation.destination, `exec ${words.join(" ")}`];
}

/**
 * Keep seatd credentials and settings out of SSH's SendEnv and every pane a tmux server creates: seatd's own variables
 * under every name, as the environment contract names them for any program a client starts (`isSeatdOwnKey`).
 */
function withoutSeatdAuthority(environment: Environment): Environment {
  return withoutSeatdOwn(environment);
}

export type { RemoteInvocation, RemoteProgram };
export { remoteInvocationOf, sshCommandOf, withoutSeatdAuthority };
