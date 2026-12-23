import { describe, expect, test } from "bun:test";
import { ERROR_CODES } from "./error-codes.ts";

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
});
