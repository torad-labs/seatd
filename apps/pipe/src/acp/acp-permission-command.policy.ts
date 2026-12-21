/*
 * How a Bash rule's command meets the command a call runs (#135, `acp-permission-rules.policy.ts`). An allow is strict:
 * a prefix rule allows only a command with no shell syntax, and spacing or quoting it does not spell as written is not
 * allowed. A deny or an ask is generous: it looks at each part of the command, as the shell would split it, with quotes
 * and escapes taken out, runs of spaces made one and letter case ignored, both as written and with each leading
 * assignment set aside, after a wrapper (`sudo`, `env -u PAGER`) from any later word, and a program by its path or its
 * name alone. A command the shell would rewrite before running (an expansion, `eval`, `sh -c`) is unreadable: where a
 * deny or an ask names commands, such a command is asked, never allowed by a rule.
 */

/** What makes a command more than one plain command: operators, substitution, redirection, escapes, line breaks. */
const SHELL_SYNTAX = /[;&|<>`$(){}\\\n\r]/u;
const COMMAND_SPLIT = /\$\(|[;&|<>`(){}\n\r]/u;
const QUOTES_AND_ESCAPES = /["'\\]/gu;
const SPACES = /\s+/u;
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/u;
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

/** A rule's command as words, as `wordsOf` reads a command. */
interface CommandWords {
  readonly words: readonly string[];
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

/** A command's words as the shell would read them: quotes and escapes taken out, letter case ignored. */
function wordsOf(text: string): readonly string[] {
  return text.replace(QUOTES_AND_ESCAPES, "").trim().toLowerCase().split(SPACES);
}

function nameOf(program: string): string {
  return program.slice(program.lastIndexOf("/") + 1);
}

/**
 * Whether the command beginning at `words[at]` is the rule's: the same words, all of them or, for a prefix rule, its
 * first ones, the program named by its path as given or by its name alone (`/bin/rm` is `rm`). Words are compared in
 * place, so a long command is never copied once for each word it could begin at.
 */
function runsAt(words: readonly string[], at: number, rule: CommandWords): boolean {
  const left = words.length - at;
  if (left < rule.words.length || (!rule.isPrefix && left !== rule.words.length)) {
    return false;
  }
  const [first = "", ...rest] = rule.words;
  const program = words[at] ?? "";
  return (
    (program === first || nameOf(program) === first) &&
    rest.every((word, index) => words[at + 1 + index] === word)
  );
}

/**
 * Where a command in one part of a command may begin: at its start, after each leading assignment, and, after a
 * wrapper (`sudo`, `/usr/bin/env`, `nice`, by its path or its name), at every word that follows it. A wrapper's options
 * may take values of their own (`env -u PAGER`, `sudo -u root`) that cannot be told apart from the command it runs, so
 * any later word may begin that command, and a rule names the wrapper itself as much as what it runs.
 */
function startsOf(words: readonly string[]): readonly number[] {
  const starts = [0];
  let start = 0;
  while (start < words.length && ASSIGNMENT.test(words[start] ?? "")) {
    start += 1;
    starts.push(start);
  }
  if (COMMAND_WRAPPERS.has(nameOf(words[start] ?? ""))) {
    for (let at = start + 1; at < words.length; at += 1) {
      starts.push(at);
    }
  }
  return starts;
}

/** Whether a deny or an ask rule names `command`, or any part of it, however it is read. */
function commandCaught(command: string | undefined, specifier: CommandSpecifier): boolean {
  if (command === undefined) {
    return false;
  }
  const rule = { words: wordsOf(specifier.text), isPrefix: specifier.isPrefix };
  return [command, ...command.split(COMMAND_SPLIT)].some((part) => {
    const words = wordsOf(part);
    return startsOf(words).some((at) => runsAt(words, at, rule));
  });
}

/** Whether what runs cannot be read from the command's text, or the call's command could not be read at all. */
function isUnreadableCommand(command: string | undefined): boolean {
  return command === undefined || REWRITTEN.test(command);
}

export { commandAllows, commandCaught, isUnreadableCommand };
