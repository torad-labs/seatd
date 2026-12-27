import { takeGlobalOptions } from "./global-options.policy.ts";

const DOCUMENT = /\.(?:ts|json|plan)$/u;
const aliases = new Map([
  ["ps", "list"],
  ["send", "send-message"],
]);

/** Explicit selectors take precedence. An executable, including one ending in .ts,
 * is a command. Preserve implicit source and plan operands for existing callers. */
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
  const options: string[] = [];
  while (args.length > 0) {
    const key = args[0];
    if (key === "--id" || key === "--root") {
      options.push(...args.splice(0, 2));
    } else if (key === "--json" || key?.startsWith("--id=") || key?.startsWith("--root=")) {
      options.push(...args.splice(0, 1));
    } else {
      break;
    }
  }
  const [target, ...rest] = args;
  if (target === "--program") {
    return [...globals, verb, ...options, ...rest];
  }
  if (target === "--command" || target === "--") {
    return [...globals, verb, ...options, "--", ...rest];
  }
  if (!target || target.startsWith("-") || (DOCUMENT.test(target) && !Bun.which(target, { cwd }))) {
    return argv;
  }
  return [...globals, verb, ...options, "--", ...args];
}
