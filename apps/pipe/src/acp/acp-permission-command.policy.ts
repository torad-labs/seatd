/*
 * How a Bash rule's command meets the command a call runs (#135, `acp-permission-rules.policy.ts`). An allow is strict:
 * a prefix rule allows only a command with no shell syntax, and spacing or quoting it does not spell as written is not
 * allowed. A deny or an ask is generous: it looks at each part of the command, as the shell would split it, with quotes
 * and escapes taken out, runs of spaces made one, and leading assignments and wrappers (`sudo`, `env -i`, `nice -n 5`)
 * set aside, a program's path dropped (`/bin/rm` is `rm`), letter case ignored. A command the shell would rewrite before running (an expansion, `eval`, `sh -c`) is
 * unreadable: where a deny or an ask names commands, such a command is asked, never allowed by a rule.
 */

/** What makes a command more than one plain command: operators, substitution, redirection, escapes, line breaks. */
const SHELL_SYNTAX = /[;&|<>`$(){}\\\n\r]/u;
const COMMAND_SPLIT = /\$\(|[;&|<>`(){}\n\r]/u;
const QUOTES_AND_ESCAPES = /["'\\]/gu;
const SPACES = /\s+/u;
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/u;
const WRAPPER_ARGUMENT = /^(?:-.*|\d+(?:\.\d+)?[smhd]?)$/u;
const COMMAND_WRAPPERS: ReadonlySet<string> = new Set([
  "sudo",
  "doas",
  "command",
  "builtin",
  "exec",
  "nohup",
  "time",
  "timeout",
  "env",
  "nice",
  "ionice",
  "stdbuf",
  "xargs",
]);
/** What the shell rewrites before it runs a command, so the command's text is not what runs. */
const REWRITTEN = /[$`]|(?:^|[\s;&|(])(?:eval|source|\.)\s|\b(?:ba|z|da|k|fi)?sh\s+-\w*c/u;

interface CommandSpecifier {
  readonly text: string;
  readonly isPrefix: boolean;
}

function commandIs(command: string, specifier: CommandSpecifier): boolean {
  if (specifier.isPrefix) {
    return command === specifier.text || command.startsWith(`${specifier.text} `);
  }
  return command === specifier.text;
}

/** Whether a rule allows `command`: as spelled, and for a prefix rule only a command with no shell syntax. */
function commandAllows(command: string | undefined, specifier: CommandSpecifier): boolean {
  const spelled = command?.trim();
  if (spelled === undefined || (specifier.isPrefix && SHELL_SYNTAX.test(spelled))) {
    return false;
  }
  return commandIs(spelled, specifier);
}

/** One part of a command as the shell would run it: its words, without leading assignments and wrappers. */
function runWordsOf(part: string): string {
  const words = part.replace(QUOTES_AND_ESCAPES, "").trim().split(SPACES);
  let start = 0;
  while (start < words.length) {
    const word = words[start] ?? "";
    if (ASSIGNMENT.test(word)) {
      start += 1;
    } else if (COMMAND_WRAPPERS.has(word)) {
      start += 1;
      while (start < words.length && WRAPPER_ARGUMENT.test(words[start] ?? "")) {
        start += 1;
      }
    } else {
      break;
    }
  }
  const run = words.slice(start);
  // A program named by its path runs as itself: `/bin/rm` is `rm`.
  run[0] = run[0]?.slice((run[0]?.lastIndexOf("/") ?? -1) + 1) ?? "";
  return run.join(" ").toLowerCase();
}

/** Whether a deny or an ask rule names `command`, or any part of it. */
function commandCaught(command: string | undefined, specifier: CommandSpecifier): boolean {
  if (command === undefined) {
    return false;
  }
  const loose = { text: runWordsOf(specifier.text), isPrefix: specifier.isPrefix };
  return [command, ...command.split(COMMAND_SPLIT)].some((part) => commandIs(runWordsOf(part), loose));
}

/** Whether what runs cannot be read from the command's text, or the call's command could not be read at all. */
function isUnreadableCommand(command: string | undefined): boolean {
  return command === undefined || REWRITTEN.test(command);
}

export { commandAllows, commandCaught, isUnreadableCommand };
