import { expect, test } from "bun:test";
import { contentHash } from "./content-hash.policy.ts";

const FNV_OFFSET_BASIS = 0x81_1c_9d_c5;
const FNV_HASH_OF_A = 0xe4_0c_29_2c;
const FNV_HASH_OF_FOOBAR = 0xbf_9c_f9_68;
const FNV_HASH_OF_LINE = 0xd7_35_3d_57;
const FNV_HASH_OF_BMP = 0xfb_01_0b_24;
const FNV_HASH_WITH_SURROGATES = 0xda_e0_09_c7;

test("FNV-1a returns the unsigned 32-bit hash of UTF-16 code units, starting from the offset basis", () => {
  expect(contentHash("")).toBe(FNV_OFFSET_BASIS);
  expect(contentHash("a")).toBe(FNV_HASH_OF_A);
  expect(contentHash("foobar")).toBe(FNV_HASH_OF_FOOBAR);
  expect(contentHash("hello world\n")).toBe(FNV_HASH_OF_LINE);
  expect(contentHash("é中文")).toBe(FNV_HASH_OF_BMP);
  expect(contentHash("𝄞")).toBe(FNV_HASH_WITH_SURROGATES);
});
