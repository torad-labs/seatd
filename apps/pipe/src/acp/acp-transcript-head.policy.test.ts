import { expect, test } from "bun:test";
import { wireObject } from "./acp-json.policy.ts";
import { parseAgyTranscriptHead } from "./acp-transcript.policy.ts";

/*
 * The head of `agy`'s transcript: the first model call held its input, its cache reads and its cache writes, as the
 * other two readers of `agy`'s usage count them.
 */

const INPUT = 1200;
const CACHE_READ = 15_000;
const CACHE_CREATION = 2440;
const PROMPT = "Reply with exactly: OK";

test("the first call's size counts input, cache reads and cache creation alike", () => {
  const head = [
    JSON.stringify({ type: "USER_INPUT", content: PROMPT }),
    JSON.stringify(
      wireObject([
        ["type", "PLANNER_RESPONSE"],
        ["input_tokens", INPUT],
        ["cache_read_tokens", CACHE_READ],
        ["cache_creation_tokens", CACHE_CREATION],
      ]),
    ),
  ].join("\n");
  expect(parseAgyTranscriptHead(head)).toEqual({
    firstCallTokens: INPUT + CACHE_READ + CACHE_CREATION,
    firstInputChars: PROMPT.length,
  });
});
