import type { SeatName } from "#kernel/seat-name.ts";
import type { SeatCore } from "./seat-core.service.ts";
import { programScopeOf } from "./seat-leader-life.service.ts";
import type { SeatProcessInspector } from "./seat-process-inspection.port.ts";

type SeatProcessCheckState = "owned" | "not-owned" | "unknown";

interface SeatProcessCheck {
  readonly seat: SeatName;
  readonly pid: number;
  readonly procStart: string;
  readonly state: SeatProcessCheckState;
  /** Undefined is sent as null: foreground proof is unavailable whenever ownership is not current and proven. */
  readonly isForeground: boolean | undefined;
}

function unknownCheck(input: {
  readonly seat: SeatName;
  readonly pid: number;
  readonly procStart: string;
}): SeatProcessCheck {
  return { ...input, state: "unknown", isForeground: undefined };
}

/**
 * Names whether one external wrapper PID belongs to this seat at this bounded observation point. It is deliberately
 * not a lease or authorization: a process can move or exit immediately after the reply.
 */
async function checkSeatProcess(
  core: SeatCore,
  input: { readonly seat: SeatName; readonly pid: number; readonly procStart: string },
): Promise<SeatProcessCheck | undefined> {
  const record = core.deps.registry.get(input.seat);
  const runtime = core.runtimes.get(input.seat);
  if (record === undefined || runtime === undefined) {
    return undefined;
  }
  const { state } = record;
  if (state.kind !== "live" && state.kind !== "killing") {
    return unknownCheck(input);
  }
  const inspector: SeatProcessInspector | undefined = core.deps.processInspector;
  if (inspector === undefined) {
    return unknownCheck(input);
  }
  try {
    const inspection = await inspector.check(
      { pid: state.pid, scope: programScopeOf(core, input.seat) },
      { pid: input.pid, procStart: input.procStart },
    );
    return { ...input, ...inspection };
  } catch (error) {
    core.deps.logger.warn("seat process inspection failed; reporting unknown", {
      seat: input.seat,
      pid: input.pid,
      error,
    });
    return unknownCheck(input);
  }
}

export type { SeatProcessCheck, SeatProcessCheckState };
export { checkSeatProcess };
