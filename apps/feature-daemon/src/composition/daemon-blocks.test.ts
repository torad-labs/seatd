import { expect, test } from "bun:test";
import { CORE_VERB_BLOCKS, mergeVerbBlocks } from "./daemon-blocks.ts";
import { createMemoryFeatures } from "./server-world/feature-ports.memory.ts";

test("refuses two blocks claiming the same core verb", () => {
  const { ports } = createMemoryFeatures();
  const duplicate = (): Record<string, unknown> => ({ list: ports.verbs.list });
  expect(() => mergeVerbBlocks(ports, [...CORE_VERB_BLOCKS, duplicate])).toThrow(
    "core verb 'list' is claimed by more than one block",
  );
});
