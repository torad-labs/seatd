import type { AdapterCatalog, AdapterFact } from "@seatd/protocol/pipe-interfaces.types";
import { SETUP_ACTION_FACT } from "../drivers/claude-catalog.policy.ts";
import type { DriverResult } from "../drivers/pipe-adapter.types.ts";
import { DriverState } from "./pipe-driver-state.service.ts";
import { InputLane } from "./pipe-input-lane.service.ts";
import type { PipeStreamV2Session } from "./pipe-stream.service.ts";

/** Puts what an adapter says on record, and learns from it where each input stands. */
class DriverFacts extends DriverState {
  readonly stream: PipeStreamV2Session;
  readonly isManaged: boolean;
  /** Inputs the adapter took and has not handed to the program. */
  readonly undispatched = new Set<string>();
  readonly lane: InputLane;
  constructor(stream: PipeStreamV2Session, { interfaces, facts }: AdapterCatalog, isManaged: boolean) {
    super(stream.actions, {
      hasConversation: interfaces.includes("conversation@1"),
      hasSession: Object.hasOwn(facts, "session"),
      hasSetup: Object.hasOwn(facts, SETUP_ACTION_FACT),
    });
    this.stream = stream;
    this.isManaged = isManaged;
    this.lane = new InputLane(stream.actions.owner);
  }

  publish(facts: readonly AdapterFact[]): void {
    for (const fact of facts) {
      // One that is too large for the journal leaves a gap there. Only a workflow has to stop at that.
      if (!this.stream.publishAdapterFacts([fact], { child: this.generation }) && this.isManaged) {
        throw new Error(`the fact ${fact.name} could not be recorded`);
      }
      this.record(fact);
      this.noteDispatch(fact);
      if (fact.name === "turnEnded" && !this.isManaged) {
        this.letNextIn();
      }
    }
  }

  /** What waits for the program's word on an input no longer does. A workflow does, since its proof is that word. */
  letNextIn(): void {
    for (const input of this.dispatched.keys()) {
      this.lane.unanswered.add(input);
    }
    this.actions.receiver?.server.resume();
  }

  noteDispatch({ name, payload }: AdapterFact): void {
    if (name !== "input" || typeof payload.input !== "string") {
      return;
    }
    if (payload.status === "accepted" || payload.status === "requeued") {
      this.undispatched.add(payload.input);
    } else {
      this.undispatched.delete(payload.input);
    }
  }

  report(result: DriverResult): void {
    this.publish(result.facts);
    if (result.unread !== undefined) {
      this.stream.publish(
        { kind: "gap", reason: "unreadable", stream: "stdout", detail: result.unread },
        { child: this.generation },
      );
    }
  }
}

export { DriverFacts };
