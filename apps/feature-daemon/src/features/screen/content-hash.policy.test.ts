import { describe, expect, test } from "bun:test";
import { contentHash } from "./content-hash.policy.ts";

const FNV_OFFSET_BASIS = 0x81_1c_9d_c5;
const FNV_HASH_OF_A = 0xe4_0c_29_2c;
const FNV_HASH_OF_FOOBAR = 0xbf_9c_f9_68;
const UINT32_MAX = 0xff_ff_ff_ff;

describe("contentHash", () => {
  test("the empty string is the FNV-1a offset basis", () => {
    expect(contentHash("")).toBe(FNV_OFFSET_BASIS);
  });

  test("a known string hashes to its published FNV-1a value", () => {
    // FNV-1a over the ASCII bytes of "a" and "foobar", which equal their UTF-16 code units.
    expect(contentHash("a")).toBe(FNV_HASH_OF_A);
    expect(contentHash("foobar")).toBe(FNV_HASH_OF_FOOBAR);
  });

  test("the result stays an unsigned 32-bit value", () => {
    for (const text of ["", "a", "hello world\n", "é中文"]) {
      const hash = contentHash(text);
      expect(hash).toBeGreaterThanOrEqual(0);
      expect(hash).toBeLessThanOrEqual(UINT32_MAX);
      expect(Number.isInteger(hash)).toBe(true);
    }
  });

  test("one changed character changes the hash", () => {
    expect(contentHash("builder-a\n")).not.toBe(contentHash("builder-b\n"));
  });
});
