import { describe, expect, test } from "bun:test";
import { VERB_NAMES } from "@seatd/protocol/verbs";
import { CORE_VERB_BLOCKS, mergeVerbBlocks, verbHandlersOf } from "./daemon-blocks.ts";
import { createMemoryFeatures } from "./server-world/feature-ports.memory.ts";

const compareNames = (first: string, second: string): number => first.localeCompare(second);

describe("core verb block registry", () => {
  test("every protocol verb is owned by exactly one registered VerbBlock", () => {
    const { ports } = createMemoryFeatures();
    const merged = mergeVerbBlocks(ports, CORE_VERB_BLOCKS);
    expect(Object.keys(merged).sort(compareNames)).toEqual([...VERB_NAMES].sort(compareNames));
  });

  test("the handlers the server is given serve every protocol verb, each from the one block that claims it", () => {
    const { ports } = createMemoryFeatures();
    const served = verbHandlersOf(ports);
    expect(Object.keys(served).sort(compareNames)).toEqual([...VERB_NAMES].sort(compareNames));
  });

  test("refuses two blocks claiming the same core verb", () => {
    const { ports } = createMemoryFeatures();
    const duplicate = (): Record<string, unknown> => ({ list: ports.verbs.list });
    expect(() => mergeVerbBlocks(ports, [...CORE_VERB_BLOCKS, duplicate])).toThrow(
      "core verb 'list' is claimed by more than one block",
    );
  });
});
