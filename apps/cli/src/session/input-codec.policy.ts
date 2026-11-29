import { WRITE_ENCODING, type WriteEncoding } from "@seatd/protocol/capabilities";

/** `String.fromCharCode` takes its arguments on the stack, so a long paste goes over in slices. */
const FROM_CHAR_CODE_SLICE = 8192;

/** One code unit per byte, U+0000 to U+00FF: the daemon takes each unit's low byte back. */
function latin1Of(bytes: Uint8Array): string {
  let text = "";
  for (let start = 0; start < bytes.length; start += FROM_CHAR_CODE_SLICE) {
    text += String.fromCharCode(...bytes.subarray(start, start + FROM_CHAR_CODE_SLICE));
  }
  return text;
}

/** What the gate forwarded already is the frame's `bytes`: code units that are bytes, or UTF-8 text. */
function carryAsIs(forwarded: string): string {
  return forwarded;
}

function carryAsBase64(forwarded: string): string {
  return btoa(forwarded);
}

/**
 * How the operator's keystrokes travel to the seat. The terminal hands over bytes, and a read can end in
 * the middle of a character: a paste is cut wherever the kernel's buffer filled. Decoding each read on
 * its own would turn both halves of that character into U+FFFD.
 *
 * So the bytes travel as bytes, as the legacy client sent them (`attach/Cli.kt:1215-1245`): latin1 when
 * the attach acknowledgement advertised it, one code unit per byte, else base64. A daemon that advertised
 * neither gets UTF-8 text through one streaming decoder, which holds a split character until the rest of
 * it arrives.
 */
export interface InputCodec {
  /** The `enc` every write frame carries. Undefined sends UTF-8 text. */
  readonly encoding: WriteEncoding | undefined;
  /** The bytes of one read as the string the detach gate scans. The prefix and `d` are ASCII either way. */
  read(bytes: Uint8Array): string;
  /** What the gate forwarded, as a write frame's `bytes`. */
  carry(forwarded: string): string;
}

/** latin1 first, which costs nothing in the frame, then base64, then UTF-8 text, as the legacy chose. */
export function chooseInputCodec(advertised: readonly WriteEncoding[]): InputCodec {
  if (advertised.includes(WRITE_ENCODING.latin1)) {
    return { encoding: WRITE_ENCODING.latin1, read: latin1Of, carry: carryAsIs };
  }
  if (advertised.includes(WRITE_ENCODING.base64)) {
    return { encoding: WRITE_ENCODING.base64, read: latin1Of, carry: carryAsBase64 };
  }
  const decoder = new TextDecoder("utf-8");
  return {
    encoding: undefined,
    read: (bytes: Uint8Array): string => decoder.decode(bytes, { stream: true }),
    carry: carryAsIs,
  };
}
