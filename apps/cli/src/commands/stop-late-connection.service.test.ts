import { expect, test } from "bun:test";
import type { SeatdClient } from "@seatd/client/seatd-client";
import type { Result } from "@seatd/protocol/protocol-result";
import type { WaitTimer } from "../cli/delivery-wait.service.ts";
import { type CliFailure, EXIT_CODE } from "../cli/exit-codes.policy.ts";
import { stopAcrossRestart } from "./stop-across-restart.service.ts";

/*
 * `seatd stop` that ran out of its minute while still connecting: it ends at once, and a connection that fails after
 * that is still told to the person, with the reason it gave, since a stop that may still be running is theirs to know.
 */

const SEAT = "builder-1";

/** The clock the stop is paced by, moved only when a timer runs out, which here is at once, by its whole length. */
function clockThatRunsOutAtOnce(): {
  now(): number;
  sleep(milliseconds: number): Promise<void>;
  startTimer(milliseconds: number): WaitTimer;
} {
  let nowMs = 0;
  return {
    now: (): number => nowMs,
    sleep: (milliseconds: number): Promise<void> => {
      nowMs += milliseconds;
      return Promise.resolve();
    },
    startTimer: (milliseconds: number): WaitTimer => ({
      expired: Promise.resolve().then((): void => {
        nowMs += milliseconds;
      }),
      stop: (): void => undefined,
    }),
  };
}

test("a connection that fails after the minute is told as a late failure, with the reason it gave", async () => {
  const connecting = Promise.withResolvers<Result<SeatdClient, CliFailure>>();
  const told = Promise.withResolvers<CliFailure>();

  const end = await stopAcrossRestart({
    seat: SEAT,
    connect: () => connecting.promise,
    send: () => Promise.reject(new Error("nothing is sent on a connection that never came")),
    onWait: (failure: CliFailure): void => told.resolve(failure),
    edges: clockThatRunsOutAtOnce(),
  });
  connecting.reject(new Error("the daemon reset the connection"));

  expect(end).toMatchObject({ kind: "failed", failure: { exitCode: EXIT_CODE.refused } });
  expect((await told.promise).reason).toContain(
    "late stop connection failed: the daemon reset the connection",
  );
});
