import type { TerminalTurnRules } from "#features/harnesses/harness.types.ts";
import { isRecordMatch } from "#kernel/record-rules.ts";
import {
  addedTo,
  isCopy,
  type JsonRecord,
  RunningTurn,
  type Said,
  saidIn,
  type TerminalTurn,
} from "./terminal-turn.policy.ts";
import { parseObject } from "./transcript.policy.ts";
import { isNewTurn, matchLine, type TurnQuery, turnQuery } from "./transcript-match.policy.ts";
import { extractAssistantText } from "./turn-extraction.policy.ts";

interface Own {
  readonly at: number;
  readonly isOpener: boolean;
}

interface Asked {
  /** Normalized, as the transcript's is. */
  readonly text: string;
  /** Which of the text's occurrences its delivery was confirmed on. */
  readonly ordinal: number;
}

/**
 * The turn an input is in, read line by line as the transcript grows, so that nothing is read twice. Its occurrences
 * are counted by the rules its confirmation counted them by (`transcript-match.policy.ts`).
 */
class TurnReading {
  readonly #asked: Asked;
  readonly #query: TurnQuery;
  readonly #rules: TerminalTurnRules;
  readonly #before: RunningTurn;
  readonly #others: Said[] = [];
  /** The occurrences counted so far, and once the input is found, the turns of the user's read since. */
  #seen = new Set<string>();
  #records = 0;
  #held = 0;
  #own: Own | undefined;
  /** The occurrence is a note the program wrote to itself, or a helper's, so it says nothing of the input. */
  #isNote: boolean;
  #reply: string | null = null;
  #end: { readonly isInterrupted: boolean } | undefined;

  constructor(asked: Asked, rules: TerminalTurnRules) {
    this.#asked = asked;
    this.#query = turnQuery(asked.text);
    this.#isNote = false;
    this.#rules = rules;
    this.#before = new RunningTurn(rules);
  }

  /** Undefined while the transcript does not hold the occurrence, as one written afresh does not. */
  get turn(): TerminalTurn | undefined {
    if (this.#own === undefined) {
      return undefined;
    }
    const said = { ...this.#own, reply: this.#reply, others: [...this.#others] };
    if (this.#end === undefined) {
      return { ...said, state: "running", isInterrupted: false };
    }
    return { ...said, state: "ended", isInterrupted: this.#end.isInterrupted };
  }

  add(line: string): void {
    const record = parseObject(line);
    if (record === undefined || this.#end !== undefined || this.#isNote) {
      return;
    }
    const at = this.#records;
    this.#records += 1;
    if (this.#own !== undefined) {
      this.#follow(record, at);
    } else if (this.#isOwn(line)) {
      if (saidIn(record) === undefined) {
        this.#isNote = true;
        return;
      }
      this.#own = { at, isOpener: this.#before.isUntold && record.type !== "attachment" };
      this.#seen = new Set();
      isCopy(record, this.#seen);
      this.#others.push(...addedTo(record, this.#asked.text, at));
    } else {
      this.#before.add(record);
    }
  }

  #isOwn(line: string): boolean {
    if (!isNewTurn(matchLine(line, this.#query), this.#seen)) {
      return false;
    }
    this.#held += 1;
    return this.#held === this.#asked.ordinal;
  }

  /** Whether the occurrence would be on `line`, which has no end yet and so has not been added. */
  isDueOn(line: string): boolean {
    return (
      this.#held + 1 === this.#asked.ordinal && isNewTurn(matchLine(line, this.#query), new Set(this.#seen))
    );
  }

  #follow(record: JsonRecord, at: number): void {
    this.#end = this.#rules.ended.find(({ match }) => isRecordMatch(record, match));
    if (this.#end !== undefined) {
      return;
    }
    const text = saidIn(record);
    if (text !== undefined && !isCopy(record, this.#seen)) {
      this.#others.push({ at, text });
    } else if (text === undefined && record.isSidechain !== true) {
      this.#reply = extractAssistantText(record) ?? this.#reply;
    }
  }
}

export { TurnReading };
