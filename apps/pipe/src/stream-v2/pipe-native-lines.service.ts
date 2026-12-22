/** What may wait for the program. Past it a client is told, and memory is kept. */
const MAX_WAITING_BYTES = 67_108_864;

/** A native client's messages as it wrote them, from when they are taken until they are given to the program. */
class NativeLines {
  readonly #lines = new Map<string, Uint8Array>();
  #bytes = 0;

  hasRoomFor(line: Uint8Array): boolean {
    return this.#bytes + line.byteLength <= MAX_WAITING_BYTES;
  }

  keep(id: string, line: Uint8Array): void {
    this.#lines.set(id, line);
    this.#bytes += line.byteLength;
  }

  take(id: string): Uint8Array | undefined {
    const line = this.#lines.get(id);
    if (line !== undefined && this.#lines.delete(id)) {
      this.#bytes -= line.byteLength;
    }
    return line;
  }
}

export { NativeLines };
