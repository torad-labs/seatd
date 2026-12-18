import { expect, test } from "bun:test";
import { ciShardFindings } from "./ci-shards.ts";

/*
 * The rule itself is held by scripts/ci-shards.test.ts over written workflows. This reads the one this repository
 * ships, so a matrix edited without its shards covering the suite fails here as well as in the static part of CI.
 */

test("the workflow this repository ships covers the suite", async () => {
  const yaml = await Bun.file(new URL("../.github/workflows/ci.yml", import.meta.url)).text();
  expect(ciShardFindings(yaml)).toEqual([]);
});
