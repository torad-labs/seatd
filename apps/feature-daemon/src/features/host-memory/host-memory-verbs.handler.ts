import { REFUSAL_REASON } from "@seatd/protocol/error-codes";
import type { MemoryWaitArguments } from "@seatd/protocol/verb-memory-wait";
import type { VerbReply } from "@seatd/protocol/verb-reply.types";
import { type WaitingVerbContext, type WaitingVerbHandler, waitingHandlerOf } from "#kernel/verb-handler.ts";
import type { HostMemoryService } from "./host-memory.service.ts";

/** Said in place of a figure the host does not give, so no caller is ever told a wrong one. */
const NO_FIGURE =
  "this host gives no figure for available memory: seatd reads the Linux kernel's MemAvailable, and macOS has no equal of it";

function refused(reason: string): VerbReply {
  return { kind: "refused", failure: { code: "BACKEND_DENIED", reason } };
}

async function runWaitMemory(
  context: WaitingVerbContext<HostMemoryVerbPorts>,
  args: MemoryWaitArguments,
): Promise<VerbReply> {
  const outcome = await context.features.hostMemory.wait({
    level: args.level,
    timeoutMs: args.timeoutMs,
    connectionLost: context.connectionLost,
  });
  switch (outcome.kind) {
    case "read":
      return {
        kind: "reply",
        result: {
          met: outcome.isMet,
          availableBytes: outcome.availableBytes,
          totalBytes: outcome.totalBytes ?? null,
          waited: outcome.hasWaited,
        },
      };
    case "unreadable":
      return refused(NO_FIGURE);
    case "failed":
      return refused(`available memory could not be read this time: ${outcome.reason}`);
    case "quiesced":
      return refused(REFUSAL_REASON.quiesced);
    case "dropped":
      // The caller's connection closed: no one hears this, and nothing is kept for it.
      return refused("the waiter's connection closed");
    default: {
      const unreachable: never = outcome;
      throw new Error(`unreachable memory wait outcome ${JSON.stringify(unreachable)}`);
    }
  }
}

/** The host memory block: the figure a caller waits on. */
export interface HostMemoryVerbPorts {
  readonly hostMemory: HostMemoryService;
}

export interface HostMemoryVerbs {
  readonly waitMemory: WaitingVerbHandler<MemoryWaitArguments, VerbReply>;
}

/** `waitMemory` (docs/architecture.md, "Waiting for memory"). */
export function hostMemoryVerbs(features: HostMemoryVerbPorts): HostMemoryVerbs {
  return { waitMemory: waitingHandlerOf(features, { run: runWaitMemory }) };
}
