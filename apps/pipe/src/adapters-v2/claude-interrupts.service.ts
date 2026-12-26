import type { AdapterFact } from "@seatd/protocol/pipe-interfaces.types";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import type { ActiveTurn } from "./claude-turn.types.ts";
import { accepted, refused } from "./pipe-adapter.service.ts";
import type { DriverAction, DriverResult } from "./pipe-adapter.types.ts";
import type { Evidence } from "./pipe-evidence.service.ts";
import { framed } from "./pipe-lines.policy.ts";

/** Requests to stop the turn that runs. The program's yes is one more reason the turn ended, and never its end. */
class ClaudeInterrupts {
  readonly source: Evidence;
  /** The requests the program has not answered, for as long as their turn runs. */
  readonly asked = new Set<string>();
  constructor(source: Evidence) {
    this.source = source;
  }
  stop({ id, payload }: DriverAction, active: ActiveTurn | undefined): DriverResult {
    if (active === undefined || payload.turn !== active.turn) {
      return refused("turn not open");
    }
    this.asked.add(id);
    return accepted([
      framed({
        type: "control_request",
        ...Object.fromEntries([["request_id", id]]),
        request: { subtype: "interrupt" },
      }),
    ]);
  }
  answered(response: unknown, active: ActiveTurn | undefined): AdapterFact[] {
    if (
      active === undefined ||
      !isObject(response) ||
      !isName(response.request_id) ||
      !this.asked.delete(response.request_id) ||
      response.subtype !== "success"
    ) {
      return [];
    }
    const fact = this.source.fact("interruptAcknowledged", { turn: active.turn }, { parents: [active.id] });
    active.stops.push(fact.id);
    return [fact];
  }
}

export { ClaudeInterrupts };
