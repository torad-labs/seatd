import { expect, test } from "bun:test";
import { permitsNumeric } from "./managed-numeric.service.ts";

const empty = { boot: "current", scopedBoots: [], hasOpenScoped: false };

test("only a kernel without peer pinning permits ordinary numeric control", () => {
  expect(permitsNumeric("legacy", empty)).toBe(true);
  expect(permitsNumeric("live", empty)).toBe(false);
  expect(permitsNumeric("unavailable", empty)).toBe(false);
});

test("a downgrade cannot expose a receiver retained by either journal", () => {
  expect(permitsNumeric("legacy", { ...empty, hasOpenScoped: true })).toBe(false);
  for (const boot of ["current", undefined, null]) {
    expect(permitsNumeric("legacy", { ...empty, scopedBoots: ["old", boot] })).toBe(false);
  }
  const previous = { ...empty, scopedBoots: ["old"] };
  expect(permitsNumeric("legacy", { ...previous, boot: undefined })).toBe(false);
  expect(permitsNumeric("legacy", previous)).toBe(true);
});
