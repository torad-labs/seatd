import { describe, expect, test } from "bun:test";
import { chooseInputCodec } from "./input-codec.policy.ts";

/** "é" in UTF-8, cut where a terminal read can cut it. */
const E_ACUTE = new TextEncoder().encode("é");
const E_ACUTE_FIRST = E_ACUTE.subarray(0, 1);
const E_ACUTE_SECOND = E_ACUTE.subarray(1);

/** A byte holds this many values, and a code unit's low byte is what is left after dividing by it. */
const BYTE_VALUES = 256;

/** The first three bytes of "naïve ✓ 🎉": "na" and the first half of the "ï". */
const THROUGH_HALF_OF_I_DIAERESIS = 3;

const PASTE_UNIT = "ação ";
const PASTE_REPEATS = 10_000;
const LONG_PASTE = PASTE_UNIT.repeat(PASTE_REPEATS);

/** The detach prefix (Ctrl-A) and "d", as a terminal sends them. */
const PREFIX_AND_D = new TextEncoder().encode("\u0001d");

/** The bytes a latin1 or base64 frame stands for, as the write verb reads them back. */
function bytesOfFrame(bytes: string, encoding: string | undefined): readonly number[] {
  let carried = bytes;
  if (encoding === "base64") {
    carried = atob(bytes);
  }
  return Array.from(carried, (unit) => unit.charCodeAt(0) % BYTE_VALUES);
}

describe("the keystroke codec", () => {
  test("latin1 carries a character split across two reads as its exact bytes", () => {
    const codec = chooseInputCodec(["latin1", "base64"]);
    expect(codec.encoding).toBe("latin1");
    const first = codec.carry(codec.read(E_ACUTE_FIRST));
    const second = codec.carry(codec.read(E_ACUTE_SECOND));
    const delivered = [...bytesOfFrame(first, codec.encoding), ...bytesOfFrame(second, codec.encoding)];
    expect(new TextDecoder().decode(Uint8Array.from(delivered))).toBe("é");
  });

  test("base64 carries every byte when it is the only encoding advertised", () => {
    const codec = chooseInputCodec(["base64"]);
    expect(codec.encoding).toBe("base64");
    const pasted = new TextEncoder().encode("naïve ✓ 🎉");
    const delivered = [
      ...bytesOfFrame(
        codec.carry(codec.read(pasted.subarray(0, THROUGH_HALF_OF_I_DIAERESIS))),
        codec.encoding,
      ),
      ...bytesOfFrame(codec.carry(codec.read(pasted.subarray(THROUGH_HALF_OF_I_DIAERESIS))), codec.encoding),
    ];
    expect(new TextDecoder().decode(Uint8Array.from(delivered))).toBe("naïve ✓ 🎉");
  });

  test("a paste longer than one slice arrives whole", () => {
    const codec = chooseInputCodec(["latin1"]);
    const pasted = new TextEncoder().encode(LONG_PASTE);
    const delivered = bytesOfFrame(codec.carry(codec.read(pasted)), codec.encoding);
    expect(new TextDecoder().decode(Uint8Array.from(delivered))).toBe(LONG_PASTE);
  });

  test("UTF-8 text holds a split character until its second half arrives", () => {
    const codec = chooseInputCodec([]);
    expect(codec.encoding).toBeUndefined();
    expect(codec.read(E_ACUTE_FIRST)).toBe("");
    expect(codec.read(E_ACUTE_SECOND)).toBe("é");
  });

  test("the detach prefix and d read as themselves in every encoding", () => {
    for (const advertised of [["latin1"], ["base64"], []] as const) {
      expect(chooseInputCodec(advertised).read(PREFIX_AND_D)).toBe("\u0001d");
    }
  });
});
