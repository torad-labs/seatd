import type { JsonRecord } from "../../acp/acp-json.types.ts";

/*
 * What `agy` is told besides the person's words, as system messages its `PreInvocation` hook adds. `agy` cuts one such
 * message at about 49,000 bytes, so a longer text goes in parts. Its own summary of a compacted conversation lists every
 * user message again and is cut at the same size, so nothing seatd has to say is ever sent as the user's.
 */

const MAX_PART_BYTES = 40_000;

/** `text` in pieces of at most `MAX_PART_BYTES`, none of them ending inside a character. */
function partsOf(text: string): readonly string[] {
  const encoder = new TextEncoder();
  const piece = new Uint8Array(MAX_PART_BYTES);
  const parts: string[] = [];
  let start = 0;
  do {
    const { read } = encoder.encodeInto(text.slice(start, start + MAX_PART_BYTES), piece);
    parts.push(text.slice(start, start + read));
    start += read;
  } while (start < text.length);
  return parts;
}

function systemStepsOf(title: string, text: string): readonly JsonRecord[] {
  const parts = partsOf(text);
  return parts.map((part, index) => {
    let heading = title;
    if (parts.length > 1) {
      heading = `${title}, part ${index + 1} of ${parts.length}`;
    }
    return { systemMessage: { systemMessage: `[${heading}]\n${part}` } };
  });
}

export { systemStepsOf };
