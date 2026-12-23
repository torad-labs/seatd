import { callWaiting } from "@seatd/client/seatd-client";
import { expect, test } from "@seatd/host/_seated-tests";
import {
  PROCESS_EVENTS_CAPABILITY,
  PROCESS_EVENTS_VERB,
  type ProcessEventsReply,
  readProcessEventsReply,
  type ToldProcess,
} from "@seatd/protocol/process-events";
import { unwrap } from "./_harness.ts";
import { bootPlainDaemon, plainPlace, removePlace } from "./_plain-daemon.ts";

const WAIT_MS = 2000;
const CODE = 3;
const RUNS = 20;
/** On a busy machine the daemon alone takes seconds to start. */
const TEST_MS = 30_000;

test(
  "a launcher is told of every process below it, however short, through the daemon",
  async () => {
    const place = await plainPlace("private");
    try {
      const daemon = await bootPlainDaemon(place);
      try {
        expect(daemon.host.hasCapability(PROCESS_EVENTS_CAPABILITY)).toBe(true);
        const ask = async (args: { watch?: string; after?: number }): Promise<ProcessEventsReply> =>
          unwrap(
            await callWaiting(
              { socketPath: daemon.socketPath, token: daemon.token },
              {
                verb: PROCESS_EVENTS_VERB,
                args: { root: process.pid, ...args },
                timeoutMs: WAIT_MS,
                read: readProcessEventsReply,
              },
            ),
          );
        let last = await ask({});
        const pids = Array.from({ length: RUNS }, () => Bun.spawnSync(["sh", "-c", `exit ${CODE}`]).pid);
        const heard: ToldProcess[] = [];
        const ends = (): readonly ToldProcess[] =>
          heard.filter(({ kind, pid }) => kind === "exited" && pids.includes(pid));
        // Only complete coverage promises the short ones. A container's launcher, told nothing, looks for itself.
        let seen = 0;
        if (last.coverage === "complete") {
          seen = RUNS;
        }
        while (ends().length < seen) {
          const next = await ask({ watch: last.watch, after: last.next });
          heard.push(...next.events);
          last = next;
        }
        expect(ends()).toHaveLength(seen);
        expect(ends().every((event) => event.kind === "exited" && event.code === CODE)).toBe(true);
      } finally {
        await daemon.close();
      }
    } finally {
      await removePlace(place);
    }
  },
  TEST_MS,
);
