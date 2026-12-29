/*
 * How a Bash rule's command meets the command a call runs (#135, `acp-permission-rules.policy.ts`). An allow is strict:
 * a prefix rule allows only a command with no shell syntax, and spacing or quoting it does not spell as written is not
 * allowed. A deny or an ask is generous: it looks at each part of the command, as the shell would split it, with quotes
 * and escapes taken out, runs of spaces made one and letter case ignored, both as written and with each leading
 * assignment, shell keyword (`then`, `do`, `!`) and redirection set aside, after a wrapper (`sudo`, `env -u PAGER`) from
 * any later word, in the text a shell is given to run (`bash --norc -c`), and a program by its path or its name alone.
 * A command the shell would rewrite before running (an expansion, `eval`, `sh -c`) is unreadable: where a deny or an ask
 * names commands and no deny catches it, such a command is asked, never allowed by a rule.
 */

/** What makes a command more than one plain command: operators, substitution, redirection, escapes, line breaks. */
const SHELL_SYNTAX = /[;&|<>`$(){}\\\n\r]/u;
const COMMAND_SPLIT = /\$\(|[;&|<>`(){}\n\r]/u;
const QUOTES_AND_ESCAPES = /["'\\]/gu;
const SPACES = /\s+/u;
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/u;
/** The shell's words that a command follows. `for` and `case` are followed by a name, and `{` and `(` split. */
const KEYWORDS: ReadonlySet<string> = new Set([
  "if",
  "then",
  "elif",
  "else",
  "while",
  "until",
  "do",
  "!",
  "coproc",
]);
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
const SHELLS: ReadonlySet<string> = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish"]);
const SHELL_OPTION = /^[-+]./u;
const SHELL_OPTION_WITH_VALUE = /^(?:[-+]\w*o|--rcfile|--init-file)$/u;
const RUNS_NEXT_WORD = /^-(?:\w*c|-command$)/u;
/** An escaped character. An escaped newline is none at all to the shell: the next line goes on where it stood. */
const ESCAPED = /\\([\s\S])/gu;
/** What the shell rewrites before it runs a command, so the command's text is not what runs. */
const REWRITTEN = /[$`]|(?:^|[\s;&|(])(?:eval|source|\.)\s/u;
/** A redirection and its target, which may stand before the command it is for (`2>log rm x`). */
const REDIRECTION =
  /(?:\b\d+)?(?:<{1,3}-?|<?>{1,2}\|?)&?\s*(?:"[^";&|\n]*"|'[^';&|\n]*'|\\[\s\S]|[^\s;&|<>(){}"'\\])+/gu;
const HERE_DOCUMENT = "<<";
/** A comment, an escaped character or a quoted text: a comment is matched so that no quote in it opens a text. */
const COMMENT_OR_QUOTED =
  /(?<=^|[\s;&|()])(?<!(?<!\\)(?:\\\\)*\\[\s\S])#[^\n]*|\\[\s\S]|'[^']*'|"(?:[^"\\]|\\[\s\S])*"/gu;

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

/** Where the text begins that the shell at `words[at]` is given to run (`bash --norc -c 'rm x'`); none when it is not. */
function shellTextAt(words: readonly string[], at: number): number | undefined {
  if (!SHELLS.has(nameOf(words[at] ?? ""))) {
    return undefined;
  }
  let option = at + 1;
  while (SHELL_OPTION.test(words[option] ?? "")) {
    const word = words[option] ?? "";
    if (RUNS_NEXT_WORD.test(word)) {
      return option + 1;
    }
    option += 1;
    if (SHELL_OPTION_WITH_VALUE.test(word)) {
      option += 1;
    }
  }
  return undefined;
}

/** Where the command begins that the word at `at` only leads up to, or nothing when that word is the command. */
function commandAfter(words: readonly string[], at: number): number | undefined {
  const word = words[at] ?? "";
  if (KEYWORDS.has(word) || ASSIGNMENT.test(word)) {
    return at + 1;
  }
  return shellTextAt(words, at);
}

/**
 * Where a command in one part of a command may begin: at its start, after each leading keyword and assignment, in the
 * text a shell is given to run, and, after a wrapper (`sudo`, `/usr/bin/env`, `nice`, by its path or its name), at
 * every word that follows it. A wrapper's options may take values of their own (`env -u PAGER`, `sudo -u root`) that
 * cannot be told apart from the command it runs, so any later word may begin that command, and a rule names the wrapper
 * itself as much as what it runs.
 */
function startsOf(words: readonly string[]): readonly number[] {
  const starts = [0];
  let start = 0;
  let next = commandAfter(words, start);
  while (next !== undefined) {
    start = next;
    starts.push(start);
    next = commandAfter(words, start);
  }
  if (COMMAND_WRAPPERS.has(nameOf(words[start] ?? ""))) {
    for (let at = start + 1; at < words.length; at += 1) {
      starts.push(at);
    }
  }
  return starts;
}

/** The words of each command in `code`, its redirections left out. */
function commandsIn(code: string): readonly (readonly string[])[] {
  return code.replace(REDIRECTION, " ").split(COMMAND_SPLIT).map(wordsOf);
}

/** `command` with nothing in its quotes left to split it, so a keyword in a message is no keyword of the shell's. */
function withQuotesWhole(command: string): string {
  return command.replace(COMMENT_OR_QUOTED, (text) => {
    if (text.startsWith("#")) {
      return text;
    }
    return text.split(COMMAND_SPLIT).join(" ");
  });
}

/** `command` as written and with its continued lines joined: a comment ends with its line, whatever it ends in. */
function readingsOf(command: string): readonly string[] {
  const joined = command.replace(ESCAPED, (text, character: string) => {
    if (character === "\n") {
      return "";
    }
    return text;
  });
  return [command, joined];
}

/** The words of each part of `command`. A keyword counts in a quoted text only where the shell may run that text. */
function partsOf(command: string): readonly (readonly string[])[] {
  let code = command;
  if (!(isUnreadableCommand(command) || command.includes(HERE_DOCUMENT))) {
    code = withQuotesWhole(command);
  }
  const written = command.split(COMMAND_SPLIT).map(wordsOf);
  return [wordsOf(command), ...written.filter(([first = ""]) => !KEYWORDS.has(first)), ...commandsIn(code)];
}

/** Whether a deny or an ask rule names `command`, or any part of it, however it is read. */
function commandCaught(command: string | undefined, specifier: CommandSpecifier): boolean {
  if (command === undefined) {
    return false;
  }
  const rule = { words: wordsOf(specifier.text), isPrefix: specifier.isPrefix };
  return readingsOf(command)
    .flatMap(partsOf)
    .some((words) => startsOf(words).some((at) => runsAt(words, at, rule)));
}

/** Whether what runs cannot be read from the command's text, or the call's command could not be read at all. */
function isUnreadableCommand(command: string | undefined): boolean {
  return (
    command === undefined ||
    REWRITTEN.test(command) ||
    readingsOf(command)
      .flatMap(commandsIn)
      .some((words) => words.some((_word, at) => shellTextAt(words, at) !== undefined))
  );
}

export { commandAllows, commandCaught, isUnreadableCommand };
