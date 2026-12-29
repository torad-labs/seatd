import type { Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";

const CARRIAGE_RETURN = /\r$/u;
/** A program's line may carry a picture or a whole file. Past this it is a program that forgot to end its line. */
const MAX_LINE_CHARS = 67_108_864;
/** Bytes that are not text are shown as such, never a reason to stop reading. */
function textReader(): TextDecoder {
  return new TextDecoder("utf-8");
}
function framed(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}
/** The line that asks a program of Claude Code's stream for `request`, answered under `id`. */
function controlRequest(id: string, request: Fields): string {
  return framed({ type: "control_request", ...Object.fromEntries([["request_id", id]]), request });
}
function recordOf(line: string): Fields | undefined {
  try {
    const value: unknown = JSON.parse(line);
    if (isObject(value)) {
      return value;
    }
  } catch (error) {
    if (!(error instanceof SyntaxError)) {
      throw error;
    }
  }
  return undefined;
}
class Lines {
  readonly limit: number;
  /** Lines passed over because they never seemed to end. */
  skipped = 0;
  #parts: string[] = [];
  #length = 0;
  #isSkipping: boolean;
  constructor(limit = MAX_LINE_CHARS) {
    this.limit = limit;
    this.#isSkipping = false;
  }
  push(chunk: string, isFinal = false): string[] {
    const lines: string[] = [];
    let start = 0;
    for (let end = chunk.indexOf("\n"); end !== -1; end = chunk.indexOf("\n", start)) {
      this.#add(chunk.slice(start, end));
      this.#end(lines);
      start = end + 1;
    }
    this.#add(chunk.slice(start));
    if (isFinal && this.#length > 0) {
      this.#end(lines);
    }
    return lines;
  }
  #add(part: string): void {
    this.#length += part.length;
    if (this.#length > this.limit) {
      this.#parts = [];
      this.#isSkipping = true;
    }
    if (!this.#isSkipping && part.length > 0) {
      this.#parts.push(part);
    }
  }
  #end(lines: string[]): void {
    if (this.#isSkipping) {
      this.skipped += 1;
    } else {
      lines.push(this.#parts.join("").replace(CARRIAGE_RETURN, ""));
    }
    this.#parts = [];
    this.#length = 0;
    this.#isSkipping = false;
  }
}

export { controlRequest, framed, Lines, recordOf, textReader };
