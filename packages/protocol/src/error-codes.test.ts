import { describe, expect, test } from "bun:test";
import { ERROR_CODE, ERROR_CODES, isErrorCode } from "./error-codes.ts";

const A_NUMBER = 7;

describe("the error taxonomy", () => {
  test("the five legacy codes stay ordered before later additions", () => {
    expect(ERROR_CODES).toEqual([
      "MALFORMED",
      "PRINCIPAL_DENIED",
      "UNKNOWN_SEAT",
      "SPAWN_FAILED",
      "BACKEND_DENIED",
      "DECLARATION_EXISTS",
    ]);
  });

  test("each name reaches its wire spelling", () => {
    expect(ERROR_CODE.malformed).toBe("MALFORMED");
    expect(ERROR_CODE.principalDenied).toBe("PRINCIPAL_DENIED");
    expect(ERROR_CODE.unknownSeat).toBe("UNKNOWN_SEAT");
    expect(ERROR_CODE.spawnFailed).toBe("SPAWN_FAILED");
    expect(ERROR_CODE.backendDenied).toBe("BACKEND_DENIED");
    expect(ERROR_CODE.declarationExists).toBe("DECLARATION_EXISTS");
  });

  test("the list cannot be edited by a caller that reads it", () => {
    expect(Object.isFrozen(ERROR_CODES)).toBe(true);
  });

  test("a code outside the taxonomy is not one, TIMEOUT included", () => {
    for (const code of ERROR_CODES) {
      expect(isErrorCode(code)).toBe(true);
    }
    for (const candidate of ["TIMEOUT", "malformed", "UNKNOWN", "", A_NUMBER, null, undefined, {}]) {
      expect(isErrorCode(candidate)).toBe(false);
    }
  });
});
