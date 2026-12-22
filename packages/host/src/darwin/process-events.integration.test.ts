import { describe } from "../_darwin-tests.ts";
import { processEventsContract } from "../process-events.contract.ts";
import type { ProcessEvents } from "../process-events.port.ts";
import { openDarwinProcessEvents } from "./process-events.adapter.ts";
import { createDarwinProcessFacts } from "./process-facts.adapter.ts";

function open(): ProcessEvents {
  const events = openDarwinProcessEvents(createDarwinProcessFacts());
  if (events === undefined) {
    throw new Error("the kernel gave no queue");
  }
  return events;
}

describe("macOS ProcessEvents", () => {
  processEventsContract("macOS, over kqueue", open);
});
