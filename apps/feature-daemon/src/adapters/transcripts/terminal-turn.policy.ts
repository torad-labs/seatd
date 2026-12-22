import type { TerminalTurnRules, TurnRecord } from "#features/harnesses/harness.types.ts";
import { isRecordMatch } from "#kernel/record-rules.ts";
import { normalizeTranscriptText } from "./transcript.policy.ts";
import { extractAssistantText, extractUserText, turnIdOf } from "./turn-extraction.policy.ts";

/*
 * What a program's own transcript says became of one input typed into its terminal: whether it is in the
 * conversation, what else was said to the program before that turn ended, and the turn's reply. Only the transcript
 * says so. A quiet screen, an idle verdict or a prompt that came back is never the end of a turn.
 */

interface Said {
  /** The record that holds it, counted from the transcript's first. */
  readonly at: number;
  /** Normalized. */
  readonly text: string;
}

interface TerminalTurn {
  /** `running`: the turn has not ended. */
  readonly state: "running" | "ended";
  /** The input's own record. */
  readonly at: number;
  /** Whether the input began the turn. One typed while the program was busy may join somebody else's. */
  readonly isOpener: boolean;
  /** The last thing the program said in the turn after the input; null when it said nothing. */
  readonly reply: string | null;
  /** Whether somebody stopped the turn. */
  readonly isInterrupted: boolean;
  /** Every other input the turn took in with it or after it, in order. */
  readonly others: readonly Said[];
}

type JsonRecord = Record<string, unknown>;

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

function matches(record: JsonRecord, rules: readonly TurnRecord[]): boolean {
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
function addedTo(record: JsonRecord, input: string, at: number): readonly Said[] {
  const text = (saidIn(record) ?? "").replace(input, () => "").trim();
  if (text.length === 0) {
    return [];
  }
  return [{ at, text }];
}

/** Whether a record repeats a turn of the user's that an earlier one holds: a queued message is written twice. */
function isCopy(record: JsonRecord, seen: Set<string>): boolean {
  const id = turnIdOf(record);
  if (id === undefined) {
    return false;
  }
  const isSeen = seen.has(id);
  seen.add(id);
  return isSeen;
}

/** The record of an input's occurrence, counted as its confirmation counted it (`transcript-scan.adapter.ts`). */
function recordAt(
  records: readonly JsonRecord[],
  { text, ordinal }: { readonly text: string; readonly ordinal: number },
): number | undefined {
  const seen = new Set<string>();
  const holders = [...records.keys()].filter((index) => {
    const record = records[index];
    const user = extractUserText(record);
    return (
      record !== undefined &&
      user !== undefined &&
      normalizeTranscriptText(user).includes(text) &&
      !isCopy(record, seen)
    );
  });
  return holders[ordinal - 1];
}

/**
 * The turn an input is in: `text`, normalized as the transcript's is, at the occurrence it was confirmed on. Undefined
 * when the transcript no longer holds that occurrence, as one written afresh does not.
 */
function terminalTurnIn(
  lines: readonly string[],
  input: { readonly text: string; readonly ordinal: number },
  rules: TerminalTurnRules,
): TerminalTurn | undefined {
  const records = recordsIn(lines);
  const at = recordAt(records, input);
  const own = records[at ?? records.length];
  if (at === undefined || own === undefined) {
    return undefined;
  }
  const seen = new Set<string>();
  isCopy(own, seen);
  const others = [...addedTo(own, input.text, at)];
  let reply: string | null = null;
  const before = new RunningTurn(rules, records.slice(0, at));
  const turn = { at, isOpener: before.isUntold && own.type !== "attachment" };
  for (const [index, record] of records.slice(at + 1).entries()) {
    const end = rules.ended.find(({ match }) => isRecordMatch(record, match));
    if (end !== undefined) {
      return { ...turn, state: "ended", reply, isInterrupted: end.isInterrupted, others };
    }
    const text = saidIn(record);
    if (text !== undefined && !isCopy(record, seen)) {
      others.push({ at: at + 1 + index, text });
    } else if (text === undefined && record.isSidechain !== true) {
      reply = extractAssistantText(record) ?? reply;
    }
  }
  return { ...turn, state: "running", reply, isInterrupted: false, others };
}

export type { TerminalTurn };
export { terminalTurnIn };
