import { expect, test } from "bun:test";
import { createSeatdClient } from "@seatd/client/seatd-client";
import { FLEET_CAPABILITY } from "@seatd/protocol/fleet";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { EXIT_CODE } from "../cli/exit-codes.policy.ts";
import { PLAIN_LOOKS } from "../style/_plain-look.ts";
import { isolated, newRoot, TOKEN } from "./_attach-run-fixtures.ts";
import { startDaemon } from "./_inspect-daemon.ts";
import { followFleet } from "./fleet-watch.service.ts";
import type { WaitClock } from "./wait-wake.service.ts";

/*
 * `seatd fleet watch --follow` across a daemon that goes away and comes back: how long it waits before each read.
 * The clock is the only stand-in besides the daemon. Each wait the watch asks it for is handed to the test, which ends
 * it when it chooses, so the test reads the waits themselves and nothing here depends on how long anything took.
 */

const REFRESH_MS = 250;
const SECOND_TRY_MS = 500;
const THIRD_TRY_MS = 1000;

/** A clock that moves only as the test says: each sleep is announced, and lasts until the test ends it. */
function handedClock(): { readonly clock: WaitClock; asked(): Promise<number>; end(): void } {
  let announced = Promise.withResolvers<number>();
  let current: (() => void) | undefined;
  return {
    clock: {
      now: (): number => 0,
      sleep(ms: number): { readonly done: Promise<void>; cancel(): void } {
        const slept = Promise.withResolvers<void>();
        current = slept.resolve;
        announced.resolve(ms);
        return { done: slept.promise, cancel: (): void => undefined };
      },
    },
    asked: (): Promise<number> => announced.promise,
    end(): void {
      announced = Promise.withResolvers<number>();
      current?.();
    },
  };
}

/** A daemon on the root's socket that answers every read of the fleet with an empty snapshot. */
function daemonAt(root: string): () => void {
  const snapshot = { cursor: "boot:1", isReset: false, seats: [], tasks: [], events: [] };
  return startDaemon(
    { ok: true, result: snapshot },
    { root, verb: "fleet", capabilities: [FLEET_CAPABILITY] },
  ).stop;
}

test(
  "a watch waits 250 ms between reads, backs off to a try each 2x longer while the daemon is gone, and starts over once it is back",
  isolated(async (cleanups) => {
    const root = await newRoot(cleanups);
    let stopDaemon = daemonAt(root);
    cleanups.push(() => stopDaemon());
    const opened = await createSeatdClient({ socketPath: `${root}/seatd.sock`, token: TOKEN });
    if (!opened.ok) {
      throw new Error(opened.error.reason);
    }
    const env: Record<string, string | undefined> = Object.fromEntries([["SEATD_SEAT_TOKEN", TOKEN]]);
    const output = { out: (): void => undefined, err: (): void => undefined };
    const { clock, asked, end } = handedClock();
    const following = followFleet(
      undefined,
      {
        client: opened.value,
        root,
        report: { command: "fleet", isJson: true, output, looks: PLAIN_LOOKS },
        environment: { cwd: root, env, isStdinTty: false, output, readStdin: () => Promise.resolve("") },
      },
      { clock },
    );
    const waits: number[] = [];
    /** Ends the wait that is on, after the daemon is as `change` leaves it, and takes the next wait it is asked for. */
    const next = async (change?: () => void): Promise<void> => {
      waits.push(await asked());
      change?.();
      end();
    };
    const goAway = (): void => stopDaemon();
    const comeBack = (): void => {
      stopDaemon = daemonAt(root);
    };

    await next();
    await next();
    await next(goAway);
    await next();
    await next();
    await next(comeBack);
    await next();
    await next(goAway);
    // Past its last wait the watch cannot reach a daemon, and a credential of another kind is what ends it then.
    waits.push(await asked());
    env[SEATD_VARIABLE.attachToken.current] = TOKEN;
    end();

    const live = [REFRESH_MS, REFRESH_MS, REFRESH_MS];
    const daemonGone = [REFRESH_MS, SECOND_TRY_MS, THIRD_TRY_MS];
    const daemonBack = [REFRESH_MS, REFRESH_MS];
    const goneAgain = [REFRESH_MS];
    expect(await following).toBe(EXIT_CODE.refused);
    expect(waits).toEqual([...live, ...daemonGone, ...daemonBack, ...goneAgain]);
  }),
);
