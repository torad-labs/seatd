import { afterEach, describe, expect, setDefaultTimeout, test } from "@seatd/host/_seated-tests";
import { createMemoryLogger } from "#kernel/logger.memory.ts";
import { awaitValue } from "./_awaits.ts";
import { createCleanups } from "./_cleanups.ts";
import { drive, unwrap } from "./_harness.ts";
import {
  interruptedSeat,
  memoryHolderRig,
  pauseHolderSpawns,
  recoveryCancellation,
  SEAT,
} from "./_memory-holder-rig.ts";

const cleanups = createCleanups();
const rig = memoryHolderRig(cleanups);
const TEST_TIMEOUT_MS = 30_000;

setDefaultTimeout(TEST_TIMEOUT_MS);
afterEach(cleanups.runAll);

describe("cancelling an explicit start after an earlier stop", () => {
  test.each(["stop", "undeclare"] as const)(
    "%s during admission preserves the newer cancellation",
    async (verb) => {
      const { home, holder } = await interruptedSeat(rig);
      const paused = pauseHolderSpawns(holder);
      holder.failNextSpawn("temporarily unavailable");
      const logger = createMemoryLogger();
      const daemon = await rig.bootOver(home, holder, { logger, bootId: "repeated-cancellation-boot" });
      await awaitValue(daemon, () => paused.isSpawning() || undefined, { what: "initial restoration" });
      const firstStop = daemon.host.stop(SEAT);
      paused.release();
      unwrap(await drive(daemon.root, firstStop));
      const earlier = (await recoveryCancellation(home, SEAT)) ?? 0;
      expect(earlier).toBeGreaterThan(0);
      await daemon.stop();
      const delayed = pauseHolderSpawns(holder);
      const next = await rig.bootOver(home, holder, { bootId: "repeated-cancellation-boot" });
      const control = await next.connect(next.hostToken);
      cleanups.add(async (): Promise<void> => control.close());
      const started = next.host.start({ seat: SEAT });
      await awaitValue(next, () => delayed.isSpawning() || undefined, { what: "explicit start admission" });
      const cancelled = control[verb](SEAT).then((result): void => {
        expect(result.ok).toBe(true);
      });
      await awaitValue(
        next,
        async () => ((await recoveryCancellation(home, SEAT)) ?? 0) > earlier || undefined,
        {
          what: "the newer cancellation recorded before launch completes",
        },
      );
      delayed.release();
      unwrap(await drive(next.root, started));
      await drive(next.root, cancelled);
      expect((await recoveryCancellation(home, SEAT)) ?? 0).toBeGreaterThan(earlier);
    },
  );
});
