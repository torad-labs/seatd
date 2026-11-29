interface OptionGrammar {
  /** Options that take one value: `--model gpt-5`, `--model=gpt-5`, `-m gpt-5`, `-mgpt-5` or `-m=gpt-5`. */
  readonly values: readonly string[];
  /** Options that take no value, and refuse one given with `=`. */
  readonly switches: readonly string[];
  /** How many words `-i` and `--image` take when the image is not attached: every one up to the next flag, or one. */
  readonly images: "every" | "one";
  /** Options that print and exit, so the launch runs no session. */
  readonly exits: readonly string[];
  readonly imageFlags?: readonly string[];
}

const END_OF_OPTIONS = "--";

/** True for a word an option can take as its value: any but a flag, `-` for standard input included. */
function isValueWord(word: string | undefined): word is string {
  return word !== undefined && (word === "-" || !word.startsWith("-"));
}

/** An argument's option name, and whether its value is attached to it: `--cd=DIR` or `-CDIR`. */
function optionNameOf(arg: string): { readonly name: string; readonly isAttached: boolean } {
  if (!arg.startsWith("--")) {
    return { name: arg.slice(0, 2), isAttached: arg.length > 2 };
  }
  const equals = arg.indexOf("=");
  if (equals === -1) {
    return { name: arg, isAttached: false };
  }
  return { name: arg.slice(0, equals), isAttached: true };
}

/** The index of the last word an image option takes: every word after its first, up to the next flag. */
function lastImageWord(args: readonly string[], first: number): number {
  let last = first;
  while (isValueWord(args[last + 1])) {
    last += 1;
  }
  return last;
}

function lastArgOf(
  args: readonly string[],
  at: { readonly index: number; readonly grammar: OptionGrammar },
): number | "exits" | undefined {
  const arg = args[at.index] ?? "";
  const { name, isAttached } = optionNameOf(arg);
  const { grammar } = at;
  if (grammar.exits.includes(name)) {
    return "exits";
  }
  if (grammar.switches.includes(name)) {
    if (isAttached) {
      return undefined;
    }
    return at.index;
  }
  const isImage = grammar.imageFlags?.includes(name) === true;
  if (!(isImage || grammar.values.includes(name))) {
    return undefined;
  }
  if (isAttached) {
    return at.index;
  }
  if (!isValueWord(args[at.index + 1])) {
    return undefined;
  }
  if (isImage && grammar.images === "every") {
    return lastImageWord(args, at.index + 1);
  }
  return at.index + 1;
}

/** Whether an option is described, independently of whether its supplied value is valid. */
function isKnownOption(arg: string, grammar: OptionGrammar): boolean {
  const { name } = optionNameOf(arg);
  return (
    grammar.values.includes(name) ||
    grammar.switches.includes(name) ||
    grammar.exits.includes(name) ||
    grammar.imageFlags?.includes(name) === true
  );
}

export type { OptionGrammar };
export { END_OF_OPTIONS, isKnownOption, lastArgOf };
