import { isJsonObjectValue } from "./field-readers.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";

/** What a program's transcript says became of a message typed into its terminal. */
type TerminalTurnReading = Readonly<{
  /**
   * `queued`: not typed yet. `waiting`: it may have been typed, and its record is not there yet. `unbound`: no record
   * will ever say, and `reason` is why. `isUnsent`: the program was given nothing.
   */
  state: "queued" | "waiting" | "running" | "ended" | "unbound";
  /** Which record of the transcript holds the message; null until one does. */
  at: number | null;
  /** Whether the message began the turn, rather than joining one somebody else began. */
  isOpener: boolean;
  reply: string | null;
  /** Whether somebody stopped the turn, so that what the program said last is no reply. */
  isInterrupted: boolean;
  /** What else was said to the program in that turn, with the message or after it, each with the record that holds it. */
  others: readonly Readonly<{ at: number; text: string }>[];
  reason: string | null;
  isUnsent: boolean;
}>;

function isCount(value: JsonValue | undefined): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

const TURN_STATES: readonly unknown[] = ["queued", "waiting", "running", "ended", "unbound"];
function isTerminalTurn(row: JsonObject): boolean {
  return (
    TURN_STATES.includes(row.state) &&
    (row.at === null || isCount(row.at)) &&
    typeof row.isOpener === "boolean" &&
    typeof row.isInterrupted === "boolean" &&
    typeof row.isUnsent === "boolean" &&
    (row.reason === null || typeof row.reason === "string") &&
    (row.reply === null || typeof row.reply === "string") &&
    Array.isArray(row.others) &&
    row.others.every(
      (other) => isJsonObjectValue(other) && isCount(other.at) && typeof other.text === "string",
    )
  );
}

export type { TerminalTurnReading };
export { isTerminalTurn };
