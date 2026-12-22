import type { TerminalTurnRules } from "#features/harnesses/harness.types.ts";
import { isRecordMatch } from "#kernel/record-rules.ts";
import { normalizeTranscriptText } from "./transcript.policy.ts";
import { extractAssistantText, extractUserText } from "./turn-extraction.policy.ts";

/*
 * What a program's own transcript says became of one input typed into its terminal: whether it is in the
 * conversation, what else was said to the program before that turn ended, and the turn's reply. Only the transcript
 * says so. A quiet screen, an idle verdict or a prompt that came back is never the end of a turn.
 */

interface TerminalTurn {
  /** `waiting`: the input is not in the transcript yet. `running`: its turn has not ended. */
  readonly state: "waiting" | "running" | "ended";
  /** Whether the input began the turn. One typed while the program was busy may join somebody else's. */
  readonly isOpener: boolean;
  /** The last thing the program said in the turn after the input; null when it said nothing. */
  readonly reply: string | null;
  /** Every other input the turn took in with it or after it, in order, normalized. */
  readonly others: readonly string[];
}

type JsonRecord = Record<string, unknown>;

const WAITING: TerminalTurn = { state: "waiting", isOpener: false, reply: null, others: [] };

function recordOf(line: string): JsonRecord | undefined {
  try {
    const value: unknown = JSON.parse(line);
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      return Object.fromEntries(Object.entries(value));
    }
  } catch (error) {
    if (!(error instanceof SyntaxError)) {
      throw error;
    }
  }
  return undefined;
}

/** What somebody said to the program: not a note the program wrote to itself, nor a helper's own conversation. */
function saidIn(record: JsonRecord): string | undefined {
  if (record.isMeta === true || record.isSidechain === true) {
    return undefined;
  }
  const text = extractUserText(record);
  if (text === undefined) {
    return undefined;
  }
  return normalizeTranscriptText(text);
}

function matches(record: JsonRecord, rules: TerminalTurnRules["ended"]): boolean {
  return rules.some(({ match }) => isRecordMatch(record, match));
}

function recordsIn(lines: readonly string[]): readonly JsonRecord[] {
  return lines.map(recordOf).filter((read) => read !== undefined);
}

/** What the turn that runs at the end of some records has been told so far. */
class RunningTurn {
  readonly #rules: TerminalTurnRules;
  #said = 0;
  #isOpened: boolean;

  constructor(rules: TerminalTurnRules, before: readonly JsonRecord[]) {
    this.#rules = rules;
    this.#isOpened = false;
    for (const record of before) {
      this.add(record);
    }
  }

  get isUntold(): boolean {
    return this.#said === 0;
  }

  add(record: JsonRecord): void {
    if (matches(record, this.#rules.ended)) {
      this.#said = 0;
      this.#isOpened = false;
    } else if (!this.#isOpened && matches(record, this.#rules.opened ?? [])) {
      // What the program told itself before its turn's own record, such as the project's instructions, is no input.
      this.#said = 0;
      this.#isOpened = true;
    } else if (saidIn(record) !== undefined) {
      this.#said += 1;
    }
  }
}

/** What an input's own record says besides it: words somebody added before it was sent, or an input sent with it. */
function addedTo(record: JsonRecord | undefined, input: string): readonly string[] {
  if (record === undefined) {
    return [];
  }
  const added = (saidIn(record) ?? "").replace(input, () => "").trim();
  if (added.length === 0) {
    return [];
  }
  return [added];
}

/** The turn after its input: one record more. */
function followed(turn: TerminalTurn, record: JsonRecord): TerminalTurn {
  const said = saidIn(record);
  if (said !== undefined) {
    return { ...turn, others: [...turn.others, said] };
  }
  if (record.isSidechain === true) {
    return turn;
  }
  return { ...turn, reply: extractAssistantText(record) ?? turn.reply };
}

/**
 * The turn `input` is in. `before` are the whole lines there when it was sent and `since` those written after, so a text
 * sent twice is never found where it was first. `input` is normalized as the transcript's text is.
 */
function terminalTurnIn(
  transcript: { readonly before: readonly string[]; readonly since: readonly string[] },
  input: string,
  rules: TerminalTurnRules,
): TerminalTurn {
  const running = new RunningTurn(rules, recordsIn(transcript.before));
  const records = recordsIn(transcript.since);
  const entry = records.findIndex((record) => saidIn(record)?.includes(input) === true);
  if (entry < 0) {
    return WAITING;
  }
  for (const record of records.slice(0, entry)) {
    running.add(record);
  }
  const isOpener = running.isUntold && records[entry]?.type !== "attachment";
  const rest = records.slice(entry + 1);
  const end = rest.findIndex((record) => matches(record, rules.ended));
  const start: TerminalTurn = {
    ...WAITING,
    state: "running",
    isOpener,
    others: addedTo(records[entry], input),
  };
  if (end < 0) {
    return rest.reduce(followed, start);
  }
  return { ...rest.slice(0, end).reduce(followed, start), state: "ended" };
}

export type { TerminalTurn };
export { terminalTurnIn };
