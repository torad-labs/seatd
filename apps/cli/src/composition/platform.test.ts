import { expect, test } from "bun:test";
import { createProcessFactsMemory } from "@seatd/host/process-facts.memory";
import { translationFacts } from "./platform.ts";

/* What doctor and upgrade read to tell an Intel seatd on Apple silicon, and go on without where it cannot be read. */

test("a Mac whose processes cannot be read says nothing of Rosetta, and stops neither doctor nor upgrade", () => {
  const facts = createProcessFactsMemory();
  expect(translationFacts("darwin", () => facts)).toBe(facts);
  const refused = (): never => {
    throw new Error("seatd cannot read processes on this macOS: a field moved");
  };
  expect(translationFacts("darwin", refused)).toBeUndefined();
  expect(translationFacts("linux", refused)).toBeUndefined();
});
