import { expect, test } from "bun:test";
import type { ProcessEvents } from "@seatd/host/process-events.port";
import { err } from "@seatd/protocol/protocol-result";
import type { PipeTimer } from "../pipe/pipe-timer.service.ts";
import { openProcessEvents } from "./open-process-events.service.ts";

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
  const due: (() => void)[] = [];
  const timer: PipeTimer = {
    now: () => 0,
    monotonicNow: () => 0,
    after: (_milliseconds: number, fire: () => void) => {
      due.push(fire);
      return () => undefined;
    },
  };
  const said: string[] = [];
  const opening = openProcessEvents({
    connect: () => reached.promise.then(() => err({ reason: "no daemon" })),
    own: () => own,
    timer,
    launcher: 1,
    err: (line: string) => said.push(line),
  });
  due[0]?.();
  expect(await opening).toBeUndefined();
  expect(isClosed).toBe(false);
  reached.resolve();
  await Bun.sleep(1);
  expect(isClosed).toBe(true);
  expect(said).toEqual([]);
});
