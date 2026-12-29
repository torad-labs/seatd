import { expect, test } from "bun:test";
import { AGY_CAPTURE_OPS } from "./_acp-agy-capture.ts";
import { runQuietModel } from "./_acp-session-quiet-model.ts";

/*
 * What a real `agy` sends, kept from one capture (`_acp-agy-capture.ts`): the capture's own order, played through the
 * real translator as the quiet model plays any order, keeps every invariant that model checks.
 */

test("the capture's order, played through the translator as the quiet model plays any order, keeps every invariant", async () => {
  const found = await runQuietModel(AGY_CAPTURE_OPS);
  expect(found.broken).toEqual([]);
  expect(found.reached.has("texts said")).toBe(true);
});
