import { programNameOf } from "@seatd/client/seat-name";
import { seatNameAt } from "@seatd/client/seat-naming";
import { resolveWorkDir } from "@seatd/client/working-directory";
import { namesHeldBy, readListResult } from "@seatd/protocol/verb-results-roster";
import type { CliEnvironment } from "../cli/cli-environment.types.ts";
import { connectToDaemon } from "../cli/fleet-connection.adapter.ts";
import { runRemoteIfRequested } from "../cli/remote-ssh.adapter.ts";
import { runSeatdHere } from "../cli/seatd-run.service.ts";
import { SEAT_SWITCH_OPTIONS, SEAT_VALUE_OPTIONS } from "./launch-options.policy.ts";

const USAGE =
  "usage: seat [--remote SSH_DESTINATION] [--name NAME] [--group GROUP] [--work LABEL] [--work-dir DIR] [--model MODEL] [--effort EFFORT] [--env KEY=VALUE]... [--root PATH] [--detach] [--read-only] [--json] [--] COMMAND [ARGUMENT ...]";

interface LaunchOptions {
  name: string | undefined;
  root: string | undefined;
  group: string | undefined;
  work: string | undefined;
  workDir: string | undefined;
  model: string | undefined;
  effort: string | undefined;
  readonly envVars: string[];
  isDetached: boolean;
  isReadOnly: boolean;
  isJson: boolean;
  index: number;
}

function splitInlineOption(word: string): { readonly flag: string; readonly inline: string | undefined } {
  const equals = word.indexOf("=");
  if (equals < 2 || !word.startsWith("--")) {
    return { flag: word, inline: undefined };
  }
  return { flag: word.slice(0, equals), inline: word.slice(equals + 1) };
}

function assignValueOption(options: LaunchOptions, flag: string, value: string): void {
  switch (flag) {
    case "--root":
      options.root = value;
      return;
    case "--group":
    case "-g":
      options.group = value;
      return;
    case "--work":
    case "-w":
      options.work = value;
      return;
    case "--work-dir":
    case "-C":
      options.workDir = value;
      return;
    case "--model":
    case "-m":
      options.model = value;
      return;
    case "--effort":
      options.effort = value;
      return;
    case "--env":
    case "-e":
      options.envVars.push(value);
      return;
    default:
      options.name = value;
  }
}

function applySwitchOption(options: LaunchOptions, flag: string): void {
  if (flag === "--read-only") {
    options.isReadOnly = true;
    return;
  }
  options.isDetached = true;
  if (flag === "--json") {
    options.isJson = true;
  }
}

function consumeWordAt(
  options: LaunchOptions,
  argv: readonly string[],
): "continue" | "stop" | "help" | "usage" {
  const word = argv[options.index] ?? "";
  if (word === "--") {
    options.index += 1;
    return "stop";
  }
  if (word === "--help" || word === "-h") {
    return "help";
  }
  const { flag, inline } = splitInlineOption(word);
  if (SEAT_SWITCH_OPTIONS.has(flag)) {
    if (inline !== undefined) {
      return "usage";
    }
    applySwitchOption(options, flag);
    return "continue";
  }
  if (!SEAT_VALUE_OPTIONS.has(flag)) {
    return "stop";
  }
  const value = inline ?? argv[options.index + 1];
  if (value === undefined || value.length === 0) {
    return "usage";
  }
  assignValueOption(options, flag, value);
  if (inline === undefined) {
    options.index += 1;
  }
  return "continue";
}

function optionsOf(argv: readonly string[], isTty: boolean): LaunchOptions | "help" | "usage" {
  const options: LaunchOptions = {
    name: undefined,
    root: undefined,
    group: undefined,
    work: undefined,
    workDir: undefined,
    model: undefined,
    effort: undefined,
    envVars: [],
    isDetached: !isTty,
    isReadOnly: false,
    isJson: false,
    index: 0,
  };
  for (; options.index < argv.length; options.index += 1) {
    const step = consumeWordAt(options, argv);
    if (step === "help" || step === "usage") {
      return step;
    }
    if (step === "stop") {
      break;
    }
  }
  if (options.isReadOnly && options.isDetached) {
    return "usage";
  }
  return options;
}

async function takenNamesOf(
  environment: CliEnvironment,
  root: string | undefined,
): Promise<ReadonlySet<string>> {
  const connected = await connectToDaemon({ env: environment.env, rootFlag: root });
  if (!connected.ok) {
    return new Set();
  }
  try {
    const listed = await connected.value.call("list", { read: readListResult });
    if (!listed.ok) {
      return new Set();
    }
    return namesHeldBy(listed.value.seats);
  } finally {
    connected.value.close();
  }
}

function effectiveWorkDirOf(configured: string | undefined, baseCwd: string): string {
  if (configured !== undefined) {
    return resolveWorkDir({ path: configured, cwd: baseCwd });
  }
  return baseCwd;
}

async function nameOf(options: LaunchOptions, command: string, environment: CliEnvironment): Promise<string> {
  if (options.name !== undefined) {
    return options.name;
  }
  const effectiveCwd = effectiveWorkDirOf(options.workDir, environment.cwd);
  const taken = await takenNamesOf(environment, options.root);
  return await seatNameAt({ cwd: effectiveCwd, session: programNameOf(command), taken });
}

function appendDeclarationFlags(line: string[], options: LaunchOptions): void {
  if (options.group !== undefined) {
    line.push("--group", options.group);
  }
  if (options.work !== undefined) {
    line.push("--work", options.work);
  }
  if (options.model !== undefined) {
    line.push("--model", options.model);
  }
  if (options.effort !== undefined) {
    line.push("--effort", options.effort);
  }
  for (const assignment of options.envVars) {
    line.push("--env", assignment);
  }
}

function commandLineOf(
  options: LaunchOptions,
  argv: readonly string[],
  launch: { readonly cwd: string; readonly name: string },
): readonly string[] {
  const effectiveWorkDir = effectiveWorkDirOf(options.workDir, launch.cwd);
  const command = argv[options.index] ?? "";
  const line: string[] = [];
  if (options.root !== undefined) {
    line.push("--root", options.root);
  }
  if (options.isJson) {
    line.push("--json");
  }
  line.push("start", launch.name, "--provider", command, "--work-dir", effectiveWorkDir);
  appendDeclarationFlags(line, options);
  if (!options.isDetached) {
    line.push("--attach");
    if (options.isReadOnly) {
      line.push("--read-only");
    }
  }
  line.push("--", ...argv.slice(options.index + 1));
  return line;
}

/** A terminal command's arguments are passed verbatim after its executable. */
async function runSeat(input: {
  readonly argv: readonly string[];
  readonly environment: CliEnvironment;
}): Promise<number> {
  const { argv, environment } = input;
  const remote = await runRemoteIfRequested({ ...input, program: "seat" });
  if (remote !== undefined) {
    return remote;
  }
  const options = optionsOf(argv, environment.isStdinTty);
  if (options === "help") {
    environment.output.out(USAGE);
    return 0;
  }
  if (options === "usage") {
    environment.output.err(USAGE);
    return 2;
  }
  const command = argv[options.index];
  if (command === undefined || command.length === 0) {
    environment.output.err(USAGE);
    return 2;
  }
  const name = await nameOf(options, command, environment);
  // `--remote` was read above from the words the person typed; the line built here holds only their values.
  return await runSeatdHere({
    argv: commandLineOf(options, argv, { cwd: environment.cwd, name }),
    environment,
  });
}

export { runSeat };
