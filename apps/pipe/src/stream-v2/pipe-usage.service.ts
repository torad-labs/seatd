import type { PipeAction } from "@seatd/protocol/pipe-actions.types";
import { adapterFactFromFrame } from "@seatd/protocol/pipe-stream-v2";
import type { PipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2.types";
import { writePrivateJsonAtomic } from "../adapters/host-files/pipe-journal-dir.adapter.ts";
import { createFleetMeterConsumer } from "../metering-v2/fleet-meter.service.ts";
import type { SeatOwnerBinding } from "../metering-v2/fleet-meter.types.ts";
import type { LiveDriver } from "./pipe-live-driver.service.ts";

const METERED = new Set(["turnOpened", "input", "turnEnded", "usage", "promptOpened", "promptSettled"]);

function binding(action: PipeAction | undefined): SeatOwnerBinding | undefined {
  if (action === undefined) {
    return undefined;
  }
  const { sender, id, workId } = action;
  return { owner: sender, attemptId: workId ?? id, ...(workId !== undefined && { workId }) };
}

// Committed facts are delivered synchronously before the driver settles the
// dispatched input. Neither admission nor a same-ID control establishes ownership.
function followUsage(driver: LiveDriver, directory: string): void {
  const meter = createFleetMeterConsumer({ catalog: driver.adapter.catalog });
  driver.stream.journal.subscribe(
    { kind: "after", cursorSeq: 0 },
    {
      onFrame(frame: PipeStreamV2Frame): true {
        if (frame.kind !== "fact" || frame.generation !== driver.generation || !METERED.has(frame.fact)) {
          return true;
        }
        const fact = adapterFactFromFrame(frame);
        const { input, status, opener } = fact.payload;
        if (
          fact.name === "input" &&
          typeof input === "string" &&
          (status === "entered" || status === "absorbed")
        ) {
          meter.setActiveOwner(binding(driver.dispatched.get(input)));
          // An absorbed input cannot reassign an already bound turn.
          meter.setActiveOwner(meter.recordTurnEntry(fact));
        } else if (fact.name === "turnOpened" && opener === null) {
          meter.setActiveOwner(undefined);
        }
        meter.consumeFact(fact, frame.at);
        writePrivateJsonAtomic(`${directory}/usage.json`, meter.snapshot(frame.at));
        return true;
      },
    },
  );
}

export { followUsage };
