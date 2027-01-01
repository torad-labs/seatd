import { Database, SQLiteError } from "bun:sqlite";
import { textAt } from "./agy-protobuf.policy.ts";

/*
 * The answer `agy` is writing, read from its own record of the conversation (`conversations/<id>.db`) beside it.
 * `agy` writes a step there as it goes, and to its transcript only once the step is over.
 */

/** A step in which the model answers, and where its message holds the text. */
const ANSWER_STEP = 15;
const ANSWER_FIELD = 20;
const TEXT_FIELD = 1;
/** AGY is read while it writes. A look that finds the record taken is skipped: the next one comes at once. */
const BUSY_TIMEOUT_MS = 20;

interface LiveAnswer {
  readonly step: number;
  readonly text: string;
}

/** The newest answer's step and its text so far; nothing when there is none, or the record cannot be read just now. */
function answerBeingWritten(path: string): LiveAnswer | undefined {
  try {
    using record = new Database(path, { readonly: true });
    record.run(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    const newest = record
      .query<{ step: number; message: Uint8Array | null }, [number]>(
        "SELECT idx AS step, step_payload AS message FROM steps WHERE step_type = ? ORDER BY idx DESC LIMIT 1",
      )
      .get(ANSWER_STEP);
    if (!newest?.message) {
      return undefined;
    }
    const text = textAt(newest.message, [ANSWER_FIELD, TEXT_FIELD]);
    if (text === undefined || text === "") {
      return undefined;
    }
    return { step: newest.step, text };
  } catch (error: unknown) {
    if (error instanceof SQLiteError) {
      return undefined;
    }
    throw error;
  }
}

export { answerBeingWritten };
