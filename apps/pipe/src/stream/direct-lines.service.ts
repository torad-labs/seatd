/** Strict newline-delimited UTF-8 for the direct route. An EOF fragment is never a command. */
async function* directLines(
  source: AsyncIterable<Uint8Array>,
  invalid: (kind: "encoding" | "truncated") => void,
): AsyncGenerator<string> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let held = "";
  let bad = false;
  for await (const chunk of source) {
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start);
      const end = endOffset(newline, chunk.length);
      if (!bad) {
        const decoded = decode(decoder, chunk.subarray(start, end), newline < 0);
        if (decoded === undefined) {
          bad = true;
          invalid("encoding");
        } else {
          held += decoded;
        }
      }
      if (newline < 0) {
        break;
      }
      if (!bad) {
        yield held;
      }
      held = "";
      bad = false;
      start = end + 1;
    }
  }
  checkEnd(held, decoder, invalid, bad);
}
function endOffset(newline: number, length: number): number {
  if (newline < 0) {
    return length;
  }
  return newline;
}
function decode(decoder: TextDecoder, bytes: Uint8Array, isStreaming: boolean): string | undefined {
  try {
    return decoder.decode(bytes, { stream: isStreaming });
  } catch (error: unknown) {
    if (!(error instanceof TypeError)) {
      throw error;
    }
    return undefined;
  }
}
function checkEnd(
  held: string,
  decoder: TextDecoder,
  invalid: (kind: "encoding" | "truncated") => void,
  isBad: boolean,
): void {
  if (isBad) {
    return;
  }
  const tail = decode(decoder, new Uint8Array(0), false);
  if (tail === undefined) {
    invalid("encoding");
  } else if (held.length + tail.length > 0) {
    invalid("truncated");
  }
}

export { directLines };
