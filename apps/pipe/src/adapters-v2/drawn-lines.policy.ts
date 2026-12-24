import { Lines } from "./pipe-lines.policy.ts";

const RETURNS = /\r\n?/gu;

/**
 * What a program prints for people. One that redraws a line, as a progress bar does, returns to its start and may send
 * no newline until it is done, so each drawing is a line.
 */
class DrawnLines extends Lines {
  #hasReturned: boolean;
  constructor() {
    super();
    this.#hasReturned = false;
  }
  override push(chunk: string, isFinal = false): string[] {
    let text = chunk;
    // A return and a newline are one ending, also when they come apart.
    if (this.#hasReturned && chunk.startsWith("\n")) {
      text = chunk.slice(1);
    }
    if (chunk !== "") {
      this.#hasReturned = chunk.endsWith("\r");
    }
    return super.push(text.replace(RETURNS, "\n"), isFinal);
  }
}

export { DrawnLines };
