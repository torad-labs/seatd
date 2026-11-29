import { describe, expect, test } from "bun:test";
import type { TokenBytes } from "#kernel/id-source.port.ts";
import { createCryptoIdSource } from "./crypto-id-source.adapter.ts";

const SCOPE_SUFFIX_BYTES: TokenBytes = 4;
const ATTACH_MINT_ID_BYTES: TokenBytes = 8;
const TOKEN_FILE_NAME_BYTES: TokenBytes = 16;
const SEAT_TOKEN_BYTES: TokenBytes = 32;
const TOKEN_SIZES: readonly TokenBytes[] = [
  SCOPE_SUFFIX_BYTES,
  ATTACH_MINT_ID_BYTES,
  TOKEN_FILE_NAME_BYTES,
  SEAT_TOKEN_BYTES,
];
const UUID_DRAWS = 1000;
const TOKEN_DRAWS = 1000;
const LEADING_ZERO_DRAWS = 2000;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

describe("crypto id source", () => {
  const ids = createCryptoIdSource();

  test("a uuid is a version 4 uuid", () => {
    expect(ids.uuid()).toMatch(UUID_V4);
  });

  test("uuids do not repeat", () => {
    const seen = new Set(Array.from({ length: UUID_DRAWS }, () => ids.uuid()));
    expect(seen.size).toBe(UUID_DRAWS);
  });

  for (const bytes of TOKEN_SIZES) {
    test(`a ${bytes}-byte token is ${bytes * 2} lowercase hex characters`, () => {
      expect(ids.token(bytes)).toMatch(new RegExp(`^[0-9a-f]{${bytes * 2}}$`, "u"));
    });
  }

  test("a seat token is 64 hex characters that do not repeat", () => {
    const seen = new Set(Array.from({ length: TOKEN_DRAWS }, () => ids.token(SEAT_TOKEN_BYTES)));
    expect(seen.size).toBe(TOKEN_DRAWS);
  });

  test("a token keeps the leading zero of a small byte", () => {
    // 4 bytes is 8 characters. Over many draws, a byte below 16 appears with a leading zero and the
    // length never shrinks, which a bare toString(16) would do.
    for (let draw = 0; draw < LEADING_ZERO_DRAWS; draw += 1) {
      expect(ids.token(SCOPE_SUFFIX_BYTES)).toHaveLength(SCOPE_SUFFIX_BYTES * 2);
    }
  });
});
