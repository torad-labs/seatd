import { MAX_FRAME_BYTES } from "@seatd/protocol/limits";
import type { Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";

const CARRIAGE_RETURN = /\r$/u;
function bounded(line: string): string {
  if (line.length > MAX_FRAME_BYTES || new TextEncoder().encode(line).byteLength > MAX_FRAME_BYTES) {
    throw new Error("oversized adapter frame");
  }
  return line;
}
function framed(value: unknown): string {
  return `${bounded(JSON.stringify(value))}\n`;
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
  tail = "";
  push(chunk: string, isFinal = false): string[] {
    const lines = (this.tail + chunk).split("\n");
    this.tail = bounded(lines.pop() ?? "");
    if (isFinal && this.tail.length > 0) {
      lines.push(this.tail);
      this.tail = "";
    }
    return lines.map((line) => bounded(line.replace(CARRIAGE_RETURN, "")));
  }
}

export { framed, Lines, recordOf };
