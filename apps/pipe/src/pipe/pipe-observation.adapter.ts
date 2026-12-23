import type { PipeEvent, PipeEventBody } from "@seatd/protocol/pipe-events";
import { openPipeEventServer } from "../adapters/host-files/pipe-events.adapter.ts";
import { pipeEventsOf } from "../stream-v2/pipe-legacy-events.service.ts";
import type { PipeTimer } from "./pipe-timer.service.ts";

interface PipeObservation {
  readonly observe: ReturnType<typeof pipeEventsOf>;
  close(code: number | undefined): Promise<void>;
}

/** One identity and sequence space per launcher. The stream owns the children, their numbers and their drains. */
function openPipeObservation(directory: string, timer: PipeTimer): PipeObservation {
  const server = openPipeEventServer(directory);
  const run = crypto.randomUUID();
  let seq = 0;
  let pending = 0;
  let isClosed = false;
  const publish = (body: PipeEventBody): void => {
    if (isClosed) {
      return;
    }
    if (body.kind === "started") {
      pending += 1;
    } else if (body.kind === "exited") {
      pending -= 1;
    }
    seq += 1;
    const event: PipeEvent = { v: 1, run, seq, at: timer.now(), ...body };
    server.publish(`${JSON.stringify(event)}\n`);
  };
  return {
    observe: pipeEventsOf(publish),
    async close(code: number | undefined): Promise<void> {
      if (isClosed) {
        return;
      }
      if (code !== undefined && pending === 0) {
        publish({ kind: "closed", code });
      }
      isClosed = true;
      server.close();
      await server.drained;
    },
  };
}

export type { PipeObservation };
export { openPipeObservation };
