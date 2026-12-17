import type { CheckTrigger } from "./check-record.types.ts";

/*
 * `seatd-pipe --check [HARNESS|AGENT] [--json] [--keep DIR] [--root DIR] [--trigger install|agentChange]` runs a
 * check; `seatd-pipe --check --status [--json] [--root DIR]` says what is known of every check without running one.
 */

const CHECK_USAGE =
  "usage: seatd-pipe --check [HARNESS|AGENT] [--json] [--keep DIR] [--root DIR]\n" +
  "       seatd-pipe --check --status [--json] [--root DIR]\n" +
  "       seatd-pipe --check --answer KEPT_RUN [--json] [--root DIR]\n" +
  "--keep DIR keeps the run in DIR for reading on this machine. A kept run holds private content (your paths, the\n" +
  "agent's conversation and the context it loaded); credentials are scrubbed, nothing else is. Do not publish it or\n" +
  "use it as a fixture.";
/** A flag and its value written as one word, `--flag=value`: the first `=` splits them. */
const INLINE_VALUE = /[=](?<value>.*)/su;
const VALUE_FLAGS: ReadonlySet<string> = new Set(["--keep", "--root", "--trigger", "--answer"]);
const TRIGGERS: ReadonlyMap<string, CheckTrigger> = new Map<string, CheckTrigger>([
  ["command", "command"],
  ["install", "install"],
  ["agentChange", "agentChange"],
]);

interface CheckArgs {
  readonly isStatus: boolean;
  readonly isJson: boolean;
  /** A harness id or an agent name; undefined means every check. */
  readonly target: string | undefined;
  /** A kept run to answer again with the check data in force now, instead of running the agent. */
  readonly answer: string | undefined;
  /** Where to keep the run's record; undefined removes it when the run ends. */
  readonly keep: string | undefined;
  readonly root: string | undefined;
  readonly trigger: CheckTrigger;
}

type ParsedArgs =
  | { readonly ok: true; readonly args: CheckArgs }
  | { readonly ok: false; readonly error: string };

/** Each flag's value, from `--flag=value` or `--flag value`, and the words that are not flags. */
function splitArgs(args: readonly string[]): {
  values: Map<string, string>;
  words: string[];
  error?: string;
} {
  const values = new Map<string, string>();
  const words: string[] = [];
  const queue = [...args];
  for (let arg = queue.shift(); arg !== undefined; arg = queue.shift()) {
    const [flag = "", inline] = arg.split(INLINE_VALUE);
    if (VALUE_FLAGS.has(flag)) {
      const value = inline ?? queue.shift();
      if (value === undefined || value === "") {
        return { values, words, error: `${flag} needs a value` };
      }
      values.set(flag, value);
    } else if (arg.startsWith("--") && arg !== "--json" && arg !== "--status") {
      return { values, words, error: `unknown flag ${arg}` };
    } else {
      words.push(arg);
    }
  }
  return { values, words };
}

function parseCheckArgs(args: readonly string[]): ParsedArgs {
  const split = splitArgs(args);
  if (split.error !== undefined) {
    return { ok: false, error: `${split.error}\n${CHECK_USAGE}` };
  }
  const flags = split.words.filter((word) => word.startsWith("--"));
  const targets = split.words.filter((word) => !word.startsWith("--"));
  if (targets.length > 1) {
    return { ok: false, error: `name one check at most\n${CHECK_USAGE}` };
  }
  const rawTrigger = split.values.get("--trigger") ?? "command";
  const trigger = TRIGGERS.get(rawTrigger);
  if (trigger === undefined) {
    return { ok: false, error: `--trigger is install or agentChange\n${CHECK_USAGE}` };
  }
  return {
    ok: true,
    args: {
      isStatus: flags.includes("--status"),
      isJson: flags.includes("--json"),
      target: targets[0],
      answer: split.values.get("--answer"),
      keep: split.values.get("--keep"),
      root: split.values.get("--root"),
      trigger,
    },
  };
}

export type { CheckArgs };
export { CHECK_USAGE, parseCheckArgs };
