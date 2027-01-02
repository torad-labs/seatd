/** The file of the stand-in's home that says what it holds queued. */
const QUEUED = "queued.txt";

/** The file of its home that says which rules about tools it was started with. */
const RULES = "rules.json";

/** The models it offers, by id, as it shows them. */
const MODELS: ReadonlyMap<string, string> = new Map([
  ["gemini-helium", "Gemini Helium"],
  ["gemini-neon", "Gemini Neon"],
]);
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

/** Whether one of the rules names this command, by the words it begins with. */
function isNamed(rules: readonly unknown[], command: string): boolean {
  return rules.some((rule) => {
    const words = COMMAND_RULE.exec(String(rule))?.groups?.words;
    return words !== undefined && command.startsWith(words);
  });
}

export { isNamed, MODELS, QUEUED, RULES, valuesOf };
