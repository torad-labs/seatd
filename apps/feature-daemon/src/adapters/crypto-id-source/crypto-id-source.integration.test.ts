import { describe, expect, test } from "bun:test";
import type { TokenBytes } from "#kernel/id-source.port.ts";
import { createCryptoIdSource } from "./crypto-id-source.adapter.ts";

const SCOPE_SUFFIX_BYTES: TokenBytes = 4;
const ATTACH_MINT_ID_BYTES: TokenBytes = 8;
const TOKEN_FILE_NAME_BYTES: TokenBytes = 16;
const SEAT_TOKEN_BYTES: TokenBytes = 32;
const DRAWS = 1000;
const LEADING_ZERO_DRAWS = 2000;
const SEAT_TOKEN = /^[0-9a-f]{64}$/u;
const SCOPE_SUFFIX = /^[0-9a-f]{8}$/u;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

describe("crypto id source", () => {
  const ids = createCryptoIdSource();

  test("draws distinct version 4 UUIDs", () => {
    const draws = Array.from({ length: DRAWS }, () => ids.uuid());
    expect(draws.filter((uuid) => !UUID_V4.test(uuid))).toEqual([]);
    expect(new Set(draws).size).toBe(DRAWS);
  });

  for (const bytes of [ATTACH_MINT_ID_BYTES, TOKEN_FILE_NAME_BYTES]) {
    test(`a ${bytes}-byte token is ${bytes * 2} lowercase hex characters`, () => {
      expect(ids.token(bytes)).toMatch(new RegExp(`^[0-9a-f]{${bytes * 2}}$`, "u"));
    });
  }

  test("seat tokens are distinct strings of 64 lowercase hex digits", () => {
    const tokens = Array.from({ length: DRAWS }, () => ids.token(SEAT_TOKEN_BYTES));
    expect(new Set(tokens).size).toBe(DRAWS);
    expect(tokens.filter((token) => !SEAT_TOKEN.test(token))).toEqual([]);
  });

  test("scope suffixes retain both lowercase hex digits of every byte, even small ones", () => {
    for (let draw = 0; draw < LEADING_ZERO_DRAWS; draw += 1) {
      expect(ids.token(SCOPE_SUFFIX_BYTES)).toMatch(SCOPE_SUFFIX);
    }
  });
});
