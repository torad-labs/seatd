import { defaultTerminal } from "./agy-terminal-profile.policy.ts";

/** The file of the stand-in's home that says what it holds queued. */
const QUEUED = "queued.txt";

/** The file of its home that says which rules about tools it was started with. */
const RULES = "rules.json";

/** The models it offers, by id, as it shows them. */
const MODELS: ReadonlyMap<string, string> = new Map([
  ["gemini-helium", "Gemini Helium"],
  ["gemini-neon", "Gemini Neon"],
]);
const END_OF_INPUT = "\u0004";
const { keys }: typeof defaultTerminal = defaultTerminal;
const COMMAND_RULE = /^command\((?<words>.+)\)$/u;

/** The value after each `flag` among the arguments. */
function valuesOf(args: readonly string[], flag: string): readonly string[] {
  return args.flatMap((arg, at) => {
    const value = args[at + 1];
    if (arg !== flag || value === undefined) {
      return [];
    }
    return [value];
  });
}

/** The key that what was typed begins with. */
function keyAt(typed: string): string | undefined {
  return [keys.alternate, keys.editor, keys.submit, END_OF_INPUT, keys.cancel].find((one) =>
    typed.startsWith(one),
  );
}

/** Whether one of the rules names this command, by the words it begins with. */
function isNamed(rules: readonly unknown[], command: string): boolean {
  return rules.some((rule) => {
    const words = COMMAND_RULE.exec(String(rule))?.groups?.words;
    return words !== undefined && command.startsWith(words);
  });
}

export { END_OF_INPUT, isNamed, keyAt, MODELS, QUEUED, RULES, valuesOf };
