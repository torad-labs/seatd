import { expect, test } from "bun:test";
import type { TurnEnd } from "./acp.types.ts";
import { resultFrame } from "./acp-frames.policy.ts";
import { wireObject } from "./acp-json.policy.ts";
import { isStoppedResult } from "./acp-stop-reason.policy.ts";

/*
 * A stopped turn's result, as the translator writes it, is what Claude Code writes for a stopped turn (#90), and a
 * result is read as stopped only when its `terminal_reason` says the turn was aborted, as Desktop reads one.
 */

const CONTEXT = { sessionId: "s-1", uuid: (): string => "r-1" };
/** How Desktop tells an error that is only a stop from one that failed the session. */
const STOP_MARK = /^\[ede_diagnostic\]/u;
const USAGE = { inputTokens: 1, outputTokens: 1, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 };

function endOf(fields: Partial<TurnEnd>): TurnEnd {
  return {
    stopReason: "cancelled",
    error: undefined,
    durationMs: 5,
    usage: USAGE,
    model: "m",
    window: 1000,
    ...fields,
  };
}

test("a stopped result reports the interrupted phase in its terminal reason and keeps agy's error", () => {
  for (const [isToolCut, terminalReason] of [
    [true, "aborted_tools"],
    [false, "aborted_streaming"],
  ] as const) {
    const frame = resultFrame(CONTEXT, endOf({ isToolCut, error: "agy's own error" }));
    expect(frame, terminalReason).toMatchObject(
      wireObject([
        ["subtype", "error_during_execution"],
        ["is_error", true],
        ["errors", ["[ede_diagnostic] interrupted", "agy's own error"]],
        ["terminal_reason", terminalReason],
        ["stop_reason", "cancelled"],
      ]),
    );
    expect(isStoppedResult(frame), terminalReason).toBe(true);
  }
});

test("a turn the person stopped carries no error that Desktop takes for a failure of the session", () => {
  const { errors } = resultFrame(CONTEXT, endOf({}));
  expect(errors).toEqual([expect.stringMatching(STOP_MARK)]);
});

test("a result is not read as stopped without an aborted terminal reason", () => {
  const frame = resultFrame(CONTEXT, endOf({ isToolCut: false }));
  expect(isStoppedResult({ ...frame, ...wireObject([["terminal_reason", "completed"]]) })).toBe(false);
  expect(isStoppedResult({ ...frame, ...wireObject([["terminal_reason", null]]) })).toBe(false);
  expect(isStoppedResult(resultFrame(CONTEXT, endOf({ stopReason: "end_turn" })))).toBe(false);
});
