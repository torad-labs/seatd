// The recording format of fixtures/screen-corpus: the raw chunks a PTY delivered, in order, each as base64,
// in one JSON array. Chunk boundaries are kept because the engine is fed one chunk at a time.

export function encodeRecording(chunks: readonly Uint8Array[]): string {
  const encoded = chunks.map((chunk) => chunk.toBase64());
  return JSON.stringify(encoded);
}

export function decodeRecording(text: string): Uint8Array[] {
  const parsed: unknown = JSON.parse(text);
  if (!Array.isArray(parsed)) {
    throw new TypeError("a recording is a JSON array of base64 strings");
  }
  return parsed.map((entry: unknown) => {
    if (typeof entry !== "string") {
      throw new TypeError("a recording is a JSON array of base64 strings");
    }
    return Uint8Array.fromBase64(entry);
  });
}
