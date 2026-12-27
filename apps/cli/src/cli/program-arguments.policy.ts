import { takeGlobalOptions } from "./global-options.policy.ts";

const INLINE_OPTION = /^--(?:id|root|objective|spec|program-root)=/u;
const DOCUMENT = /\.(?:ts|json|plan)$/u;
const aliases = new Map([
  ["ps", "list"],
  ["send", "send-message"],
]);

function optionWidth(key: string): 0 | 1 | 2 {
  if (["--id", "--root", "--objective", "--spec", "--program-root"].includes(key)) {
    return 2;
  }
  if (key === "--json" || INLINE_OPTION.test(key)) {
    return 1;
  }
  return 0;
}

function runArguments(args: string[], isExecutable: (name: string) => boolean): string[] {
  const options: string[] = [];
  while (args.length > 0) {
    const [key = ""] = args;
    if (key === "--program") {
      return [...options, ...args.slice(1)];
    }
    if (key === "--command" || key === "--") {
      return [...options, "--", ...args.slice(1)];
    }
    const width = optionWidth(key);
    if (width === 0) {
      break;
    }
    options.push(...args.splice(0, width));
  }
  const [target] = args;
  if (
    target === undefined ||
    target.length === 0 ||
    target.startsWith("-") ||
    (DOCUMENT.test(target) && !isExecutable(target))
  ) {
    return [...options, ...args];
  }
  return [...options, "--", ...args];
}

/** Explicit selectors take precedence. An executable, including one ending in .ts,
 * is a command. Preserve implicit source and plan operands for existing callers. */
export function programArguments(
  argv: readonly string[],
  isExecutable: (name: string) => boolean,
): readonly string[] {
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
  return [...globals, verb, ...runArguments(args, isExecutable)];
}
