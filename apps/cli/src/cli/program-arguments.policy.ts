import { takeGlobalOptions } from "./global-options.policy.ts";

const PLAN = /\\.(?:ts|json|plan)$/u;
const ID_LENGTH = 12;
const OPTIONS = new Set(["--root", "--json", "--id"]);
const aliases = new Map([
  ["ps", "list"],
  ["send", "send-message"],
]);

function launchValue(args: string[]): string | undefined {
  const value = args.shift();
  if (value === undefined || value === "" || value.startsWith("--")) {
    return;
  }
  return value;
}

function takeLaunch(args: string[]): { flags: string[]; id: string } | undefined {
  const flags: string[] = [];
  let id: string | undefined;
  while (OPTIONS.has(args[0] ?? "")) {
    const key = args.shift();
    if (key === "--json") {
      flags.push(key);
    } else if (key === "--id") {
      const name = launchValue(args);
      if (id !== undefined || name === undefined) {
        return;
      }
      id = name;
    } else {
      const root = launchValue(args);
      if (root === undefined) {
        return;
      }
      flags.push("--root", root);
    }
  }
  return { flags, id: id ?? `run-${crypto.randomUUID().slice(0, ID_LENGTH)}` };
}

/** Only options before the executable belong to seatd. The rest is literal argv. */
export function programArguments(argv: readonly string[], cwd: string): readonly string[] {
  const prefix = takeGlobalOptions(argv, () => undefined, { isAtArgvEnd: false, shouldStopAtCommand: true });
  const [verb, ...args] = prefix.rest;
  if (prefix.failure !== undefined || prefix.isHelp || verb === undefined) {
    return argv;
  }
  const globals = argv.slice(0, argv.length - prefix.rest.length);
  const alias = aliases.get(verb);
  if (alias !== undefined) {
    return [...globals, alias, ...args];
  }
  if (verb !== "run") {
    return argv;
  }
  const launch = takeLaunch(args);
  if (!launch) {
    return argv;
  }
  const isLiteral = args[0] === "--";
  if (isLiteral) {
    args.shift();
  }
  const executable = args.shift();
  if (executable === undefined || (!isLiteral && (executable.startsWith("-") || PLAN.test(executable)))) {
    return argv;
  }
  return [
    ...globals,
    ...launch.flags,
    "start",
    launch.id,
    "--provider",
    executable,
    "--work-dir",
    cwd,
    "--",
    ...args,
  ];
}
