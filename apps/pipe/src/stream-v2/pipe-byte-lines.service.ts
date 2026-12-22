/*
 * The lines of a native client, kept as the bytes it wrote: a client that already speaks the program's own protocol
 * is not to find its lines written another way.
 */

/** The longest line there is. Past it a client is told, and memory is kept. */
const MAX_LINE_BYTES = 67_108_864;
const LF = 0x0a;

/** A client's lines as the bytes they came in, each with its ending. One that never seems to end is passed over. */
class ByteLines {
  skipped = 0;
  #parts: Uint8Array[] = [];
  #length = 0;

  push(chunk: Uint8Array): Uint8Array[] {
    const lines: Uint8Array[] = [];
    let start = 0;
    for (let end = chunk.indexOf(LF); end !== -1; end = chunk.indexOf(LF, start)) {
      this.#add(chunk.subarray(start, end + 1));
      lines.push(...this.rest());
      start = end + 1;
    }
    this.#add(chunk.subarray(start));
    return lines;
  }

  /** What is held now, as the line it is: none when nothing is, or when it grew too long. */
  rest(): Uint8Array[] {
    const parts = this.#parts;
    const isTooLong = this.#length > MAX_LINE_BYTES;
    this.#parts = [];
    this.#length = 0;
    if (isTooLong) {
      this.skipped += 1;
      return [];
    }
    if (parts.length === 0) {
      return [];
    }
    return [new Uint8Array(Bun.concatArrayBuffers(parts))];
  }

  #add(part: Uint8Array): void {
    this.#length += part.byteLength;
    if (this.#length > MAX_LINE_BYTES) {
      this.#parts = [];
    } else if (part.byteLength > 0) {
      this.#parts.push(part);
    }
  }
}

export { ByteLines };
