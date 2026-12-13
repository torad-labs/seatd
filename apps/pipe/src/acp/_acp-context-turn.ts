import { createFakeAgy, type FakeAgy, ROSTER_RESULT, updateEnvelope } from "./_acp-fake.ts";
import type { JsonRecord } from "./acp.types.ts";

const WINDOW = 1_048_576;
/** agy 1.5.15's own numbers for one two-call turn: `usage_update.used` and the prompt result's summed usage. */
const CONTEXT_USED = 19_617;
const SUMMED_INPUT = 21_662;
const SUMMED_OUTPUT = 826;
const SUMMED_CACHE_READ = 16_583;

function turnAgy(promptUsage?: JsonRecord): FakeAgy {
  return createFakeAgy((method, _params, self) => {
    if (method === "initialize") {
      const meta = { antigravity: { systemPrompt: { append: true } } };
      return { kind: "result", result: { agentCapabilities: { _meta: meta } } };
    }
    if (method === "session/new") {
      self.emit(
        updateEnvelope({
          sessionUpdate: "available_commands_update",
          availableCommands: [{ name: "review", description: "Review the change in front of you" }],
        }),
      );
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/prompt") {
      self.emit(
        updateEnvelope({ sessionUpdate: "usage_update", used: CONTEXT_USED, size: WINDOW, inputTokens: 1 }),
      );
      const usage = promptUsage ?? {
        inputTokens: SUMMED_INPUT,
        outputTokens: SUMMED_OUTPUT,
        cachedReadTokens: SUMMED_CACHE_READ,
        cachedWriteTokens: 0,
      };
      return { kind: "result", result: { stopReason: "end_turn", usage } };
    }
    return { kind: "result", result: {} };
  });
}

export { CONTEXT_USED, SUMMED_CACHE_READ, SUMMED_INPUT, SUMMED_OUTPUT, turnAgy, WINDOW };
