import type { AdapterFact, Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import { SETUP_ACTION, SETUP_ACTION_FACT } from "./claude-catalog.policy.ts";
import { accepted } from "./pipe-adapter.service.ts";
import type { DriverAction, DriverResult } from "./pipe-adapter.types.ts";
import type { Evidence } from "./pipe-evidence.service.ts";
import { framed } from "./pipe-lines.policy.ts";

/**
 * The setup request of a program that speaks Claude Code's stream (`initialize`), which a caller with no front of
 * its own sends so the program loads what it was started with, such as its plugins. The program is asked once.
 * Whoever asks while it has not answered is given that answer, and whoever asks after its yes is told so at once.
 * The `setup` fact holds only the yes or the no. What the program answered with is in the journal as the line it
 * wrote, like every other line of its output, and nowhere else.
 */
class ClaudeSetup {
  readonly source: Evidence;
  /** The actions that wait for the program's answer. The first of them is the request that was sent. */
  readonly waiting: string[] = [];
  /** The request the program said yes to. */
  done: string | undefined;
  constructor(source: Evidence) {
    this.source = source;
  }
  open({ id }: DriverAction): DriverResult {
    if (this.done !== undefined) {
      return accepted([], [this.source.fact(SETUP_ACTION_FACT, { status: "ready", action: id })]);
    }
    this.waiting.push(id);
    if (this.waiting.length > 1) {
      return accepted();
    }
    return accepted([
      framed({
        type: "control_request",
        ...Object.fromEntries([["request_id", id]]),
        request: { subtype: SETUP_ACTION },
      }),
    ]);
  }
  answered(response: unknown): AdapterFact[] {
    if (!isObject(response) || this.waiting.length === 0 || response.request_id !== this.waiting[0]) {
      return [];
    }
    if (response.subtype === "success") {
      this.done = this.waiting[0];
      return this.settle({ status: "ready" });
    }
    let detail = "the program refused to set itself up";
    if (isName(response.error)) {
      detail = response.error;
    }
    return this.settle({ status: "failed", detail });
  }
  /** The program is gone, and answers nothing any more. */
  lost(): AdapterFact[] {
    return this.settle({ status: "failed", detail: "the program ended before it answered" });
  }
  settle(outcome: Fields): AdapterFact[] {
    return this.waiting
      .splice(0)
      .map((action) => this.source.fact(SETUP_ACTION_FACT, { ...outcome, action }));
  }
}

export { ClaudeSetup };
