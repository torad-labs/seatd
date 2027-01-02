import { createFakeAgy, type FakeAgy, ROSTER_RESULT, updateOf } from "./_acp-fake-connection.ts";

const WINDOW = 1_048_576;
/** agy 1.5.15's own numbers for one two-call turn: the context after its last call, and the turn's summed usage. */
const CONTEXT_USED = 19_617;
const LAST_CALL = { inputTokens: 2634, outputTokens: 400, cacheCreationInputTokens: 0 };
const SUMMED_INPUT = 21_662;
const SUMMED_OUTPUT = 826;
const SUMMED_CACHE_READ = 16_583;

function turnAgy(): FakeAgy {
  return createFakeAgy((method, _params, self) => {
    if (method === "prompt") {
      const cacheReadInputTokens = CONTEXT_USED - LAST_CALL.inputTokens - LAST_CALL.outputTokens;
      self.emit(updateOf({ sessionUpdate: "usage_update", ...LAST_CALL, cacheReadInputTokens }));
      const usage = {
        inputTokens: SUMMED_INPUT,
        outputTokens: SUMMED_OUTPUT,
        cacheCreationInputTokens: 0,
        cacheReadInputTokens: SUMMED_CACHE_READ,
      };
      return { kind: "result", result: { stopReason: "end_turn", usage } };
    }
    return { kind: "result", result: ROSTER_RESULT };
  });
}

export { CONTEXT_USED, SUMMED_CACHE_READ, SUMMED_INPUT, SUMMED_OUTPUT, turnAgy, WINDOW };
