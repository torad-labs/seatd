import { describe, expect, test } from "bun:test";
import { chooseInputCodec } from "./input-codec.policy.ts";

/** A byte holds this many values, and a code unit's low byte is what is left after dividing by it. */
const BYTE_VALUES = 256;

const PASTE_UNIT = "ação ";
const PASTE_REPEATS = 10_000;
const LONG_PASTE = PASTE_UNIT.repeat(PASTE_REPEATS);

/** The bytes a latin1 or base64 frame stands for, as the write verb reads them back. */
function bytesOfFrame(bytes: string, encoding: string | undefined): readonly number[] {
  let carried = bytes;
  if (encoding === "base64") {
    carried = atob(bytes);
  }
  return Array.from(carried, (unit) => unit.charCodeAt(0) % BYTE_VALUES);
}

describe("the keystroke codec", () => {
  test("each negotiated encoding preserves split input and exposes the detach chord to the gate", () => {
    const text = "naïve ✓ 🎉";
    const bytes = new TextEncoder().encode(text);
    const chord = new TextEncoder().encode("\u0001d");
    const negotiations = [
      [["base64", "latin1"], "latin1"],
      [["latin1", "base64"], "latin1"],
      [["base64"], "base64"],
      [[], undefined],
    ] as const;
    for (const [advertised, expected] of negotiations) {
      for (let split = 1; split < bytes.length; split += 1) {
        const codec = chooseInputCodec(advertised);
        const context = `${JSON.stringify(advertised)} split at ${split}`;
        expect(codec.encoding, context).toBe(expected);
        const head = codec.read(bytes.subarray(0, split));
        const tail = codec.read(bytes.subarray(split));
        let delivered: readonly number[];
        if (expected === undefined) {
          delivered = [...new TextEncoder().encode(codec.carry(head) + codec.carry(tail))];
        } else {
          delivered = [head, tail].flatMap((part) => bytesOfFrame(codec.carry(part), expected));
        }
        expect(delivered, context).toEqual([...bytes]);
        expect(codec.read(chord), context).toBe("\u0001d");
      }
    }
  });

  test("a paste longer than one slice arrives whole", () => {
    const codec = chooseInputCodec(["latin1"]);
    const pasted = new TextEncoder().encode(LONG_PASTE);
    const delivered = bytesOfFrame(codec.carry(codec.read(pasted)), codec.encoding);
    expect(new TextDecoder().decode(Uint8Array.from(delivered))).toBe(LONG_PASTE);
  });
});
