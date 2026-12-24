import type { PipeAction } from "@seatd/protocol/pipe-actions.types";
import type { AdapterCatalog } from "@seatd/protocol/pipe-interfaces.types";
import type { PipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2.types";
import { adapterFactFromFrame } from "@seatd/protocol/pipe-stream-v2-facts";
import {
  type RecordWriting,
  writePrivateJsonAtomic,
} from "../adapters/host-files/pipe-journal-dir.adapter.ts";
import { isMetered } from "../metering-v2/fleet-meter.policy.ts";
import { createFleetMeterConsumer } from "../metering-v2/fleet-meter.service.ts";
import type { SeatOwnerBinding } from "../metering-v2/fleet-meter.types.ts";
import { describeError } from "../pipe/pipe-relay-framing.policy.ts";
import type { PipeJournal } from "./pipe-journal.port.ts";

interface Metered {
  readonly catalog: AdapterCatalog;
  readonly journal: PipeJournal;
  /** The driver whose facts are counted, and the inputs it has handed to its program. Without one all facts are. */
  readonly driver?: { readonly generation: number; readonly dispatched: ReadonlyMap<string, PipeAction> };
}

/** Where the count is saved, and how. */
interface Saved {
  readonly directory: string;
  readonly writing: RecordWriting;
}

function binding(action: PipeAction | undefined): SeatOwnerBinding | undefined {
  if (action === undefined) {
    return undefined;
  }
  const { sender, id, workId } = action;
  return { owner: sender, attemptId: workId ?? id, ...(workId !== undefined && { workId }) };
}

// Committed facts are delivered synchronously before the driver settles the
// dispatched input. Neither admission nor a same-ID control establishes ownership.
function followUsage(
  { catalog, journal, driver }: Metered,
  { directory, writing }: Saved,
  err: (line: string) => void,
): void {
  const meter = createFleetMeterConsumer({ catalog });
  let isBehind = false;
  /** Each count replaces the one before, so one the disk does not take is made up for by the next. */
  function save(at: number): void {
    try {
      writePrivateJsonAtomic(`${directory}/usage.json`, meter.snapshot(at), writing);
      isBehind = false;
    } catch (error: unknown) {
      if (!isBehind) {
        err(`seatd-pipe: the usage count was not saved: ${describeError(error)}`);
      }
      isBehind = true;
    }
  }
  journal.subscribe(
    { kind: "after", cursorSeq: 0 },
    {
      onFrame(frame: PipeStreamV2Frame): true {
        if (frame.kind !== "fact" || !isMetered(frame.fact)) {
          return true;
        }
        if (driver !== undefined && frame.generation !== driver.generation) {
          return true;
        }
        const fact = adapterFactFromFrame(frame);
        const { input, status, opener } = fact.payload;
        if (
          fact.name === "input" &&
          typeof input === "string" &&
          (status === "entered" || status === "absorbed")
        ) {
          meter.setActiveOwner(binding(driver?.dispatched.get(input)));
          // An absorbed input cannot reassign an already bound turn.
          meter.setActiveOwner(meter.recordTurnEntry(fact));
        } else if (
          (fact.name === "turnOpened" && opener === null) ||
          (fact.name === "usage" && fact.parents.length === 0)
        ) {
          // Nobody here sent what it is about, so it is on nobody's account.
          meter.setActiveOwner(undefined);
        }
        meter.consumeFact(fact, frame.at);
        save(frame.at);
        return true;
      },
    },
  );
}

export { followUsage };
