import { managed } from "@seatd/client/seatd-client";
import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { createCleanups } from "./_cleanups.ts";
import { unwrap } from "./_harness.ts";
import { ready, settle } from "./_managed-pipe.ts";
import { boot, home, launchOf, PAST_FIRST_WAIT_MS, pidIn, SEAT } from "./_managed-restore.ts";

/* Retiring a managed session at every moment around its second start, which comes 1 to 3 seconds after its loss. */

const cleanups = createCleanups();
afterEach(cleanups.runAll);
const TEST_MS = 60_000;
const SESSIONS = 10;
const FIRST_DELAY_MS = 800;
const STEP_MS = 250;

test(
  "sessions retired just as they are started again leave nothing running",
  async () => {
    const place = await home(cleanups);
    const { host } = await boot(cleanups, place);
    const asked = launchOf(place);
    async function race(delayMs: number): Promise<void> {
      const seat = `${SEAT}-${delayMs}`;
      unwrap(await managed(host, { ...asked, launchKey: seat, session: seat, seat }));
      const { episode, ...first } = await ready(host, seat);
      process.kill(await pidIn(first, "program.json"), "SIGKILL");
      await Bun.sleep(delayMs);
      await settle(host, episode, seat);
      expect(unwrap(await managed(host, { op: "inspect", launchKey: seat })).restore?.state).toBe("ended");
    }
    const delays = Array.from({ length: SESSIONS }, (_, index) => FIRST_DELAY_MS + index * STEP_MS);
    await Promise.all(delays.map(race));
    await Bun.sleep(PAST_FIRST_WAIT_MS);
    expect(unwrap(await host.list()).seats.filter((row) => !row.hasExited)).toEqual([]);
  },
  TEST_MS,
);
