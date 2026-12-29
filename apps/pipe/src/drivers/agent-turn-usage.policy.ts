import type { Fields, TokenParts } from "@seatd/protocol/pipe-interfaces.types";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { nonEmptyString } from "./agent-turn.policy.ts";
import type { AgentTurnUsage } from "./agent-turn.types.ts";

/* What a managed turn's receipt says it used: tokens, and nothing else a program measures. */

function tokenPartsOf(value: unknown): TokenParts | undefined {
  if (!isObject(value)) {
    return undefined;
  }
  const { input, output, cacheRead, cacheWritten } = value;
  if (
    typeof input === "number" &&
    typeof output === "number" &&
    typeof cacheRead === "number" &&
    typeof cacheWritten === "number"
  ) {
    return { input, output, cacheRead, cacheWritten };
  }
  return undefined;
}

/** The tokens a usage fact counts; none for one that measures time, money or the size of the context. */
function turnUsageOf(payload: Fields): AgentTurnUsage | undefined {
  if (payload.measurement !== "tokens" || typeof payload.quantity !== "number") {
    return undefined;
  }
  const model = nonEmptyString(payload.model);
  const parts = tokenPartsOf(payload.parts);
  return {
    quantity: payload.quantity,
    unit: "tokens",
    measurement: "tokens",
    ...(model !== undefined && { model }),
    ...(parts !== undefined && { parts }),
  };
}

/** The parts are of the whole quantity, so they are left out when some of it came with none. */
function addTurnUsage(earlier: AgentTurnUsage, next: AgentTurnUsage): AgentTurnUsage {
  const { parts, ...counted } = next;
  const quantity = earlier.quantity + next.quantity;
  if (earlier.parts === undefined || parts === undefined) {
    return { ...counted, quantity };
  }
  return {
    ...counted,
    quantity,
    parts: {
      input: earlier.parts.input + parts.input,
      output: earlier.parts.output + parts.output,
      cacheRead: earlier.parts.cacheRead + parts.cacheRead,
      cacheWritten: earlier.parts.cacheWritten + parts.cacheWritten,
    },
  };
}

export { addTurnUsage, turnUsageOf };
