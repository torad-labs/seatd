import { expect, test } from "bun:test";
import type { ProcessEvents } from "@seatd/host/process-events.port";
import { err } from "@seatd/protocol/protocol-result";
import { manualPipeTimer } from "../pipe/_manual-pipe-timer.ts";
import { openProcessEvents } from "./open-process-events.service.ts";

/** How long the daemon may take to give its events, before the program starts without them. */
const DAEMON_WAIT_MS = 1000;

test("events that open only after the program was let go are closed and never used", async () => {
  let isClosed = false;
  const own: ProcessEvents = {
    coverage: "complete",
    follow: () => ({ isWhole: true, stop: () => undefined }),
    close: () => {
      isClosed = true;
    },
  };
  const reached = Promise.withResolvers<void>();
  const timer = manualPipeTimer();
  const said: string[] = [];
  const opening = openProcessEvents({
    connect: () => reached.promise.then(() => err({ reason: "no daemon" })),
    own: () => own,
    timer,
    launcher: 1,
    err: (line: string) => said.push(line),
  });
  timer.advance(DAEMON_WAIT_MS);
  expect(await opening).toBeUndefined();
  expect(isClosed).toBe(false);
  reached.resolve();
  await Bun.sleep(1);
  expect(isClosed).toBe(true);
  expect(said).toEqual([]);
});
