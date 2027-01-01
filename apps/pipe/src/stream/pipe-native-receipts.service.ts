import type { PipeAction } from "@seatd/protocol/pipe-actions.types";
import type { TranslatorAction } from "@seatd/protocol/pipe-translators.types";
import type { DrainState } from "../actions/drain-barriers.machine.ts";
import { type DriverOutcome, driverOutcomeOf, permissionCommandOf } from "./pipe-control-action.policy.ts";
import { DriverState } from "./pipe-driver-state.service.ts";
import type { StreamV2ManagedActions } from "./pipe-stream-actions.service.ts";

/** The relay orders native bytes. The same ledger and write/echo barrier as a driven program prove entry. */
class NativeReceipts extends DriverState {
  constructor(actions: StreamV2ManagedActions, generation: number) {
    super(actions, { hasConversation: true, hasSession: true, hasSetup: false }, generation);
    this.isReady = true;
  }

  bind(): void {
    if (this.actions.driver.child?.generation === this.generation) {
      this.actions.driver.native = this;
    }
  }

  holdsLane(action: PipeAction): boolean {
    // The client already orders its own messages, including those to steer the current turn.
    return action.kind !== "input" || !this.dispatched.has(action.id);
  }

  override activity(): DrainState {
    const state = super.activity();
    const { driver, options } = this.actions;
    if (driver.isRelayIdle?.() === true && !options.journal.health().hasGap) {
      return state;
    }
    return {
      generation: this.generation,
      active: [
        ...state.active,
        { generation: this.generation, kind: "deferred", id: "relay", phase: "open" },
      ],
    };
  }

  /** A native frame is already at the writer. Fence it on the same ledger without inserting it again. */
  admit(action: PipeAction): boolean {
    const { driver } = this.actions;
    const { token, daemon } = this.actions.destination();
    const { id } = action;
    if (driver.pending.has(id) || action.expectedGeneration !== driver.child?.generation) {
      return false;
    }
    driver.pending.set(id, {
      execute: () => Promise.resolve({ outcome: "uncertain" as const }),
      finish: (): void => undefined,
    });
    try {
      const receipt = daemon.atBoundary({ token, action });
      return !("error" in receipt) && receipt.outcome === "accepted";
    } finally {
      driver.pending.delete(id);
    }
  }

  /**
   * An answer to a request to use a tool is given by whoever follows the seat's prompts for its caller, which also
   * closes the caller's own prompt. It decides, when the answer would be written, whether the program still asks.
   */
  async answerPrompt(action: PipeAction): Promise<DriverOutcome> {
    const command = permissionCommandOf(action);
    const { controls } = this.actions.driver;
    if (command === undefined) {
      const detail =
        "the answer does not name its prompt, request, tool call and fingerprint with a decision";
      return { outcome: "refused", detail };
    }
    if (controls === undefined) {
      return { outcome: "refused", detail: "this seat gives its program no answer from outside its caller" };
    }
    return driverOutcomeOf(await controls.execute(command));
  }

  dispatch({ pipeAction, id }: TranslatorAction): ((isWritten: boolean) => void) | undefined {
    const { driver } = this.actions;
    if (driver.native !== this || !this.admit(pipeAction)) {
      return undefined;
    }
    this.track(pipeAction);
    this.beginWrite([id]);
    return (isWritten: boolean): void => {
      if (!isWritten) {
        // Even a late echo is not proof that the failed write completed.
        this.dispatched.delete(id);
      }
      this.endWrite([id], isWritten);
    };
  }
}

export { NativeReceipts };
