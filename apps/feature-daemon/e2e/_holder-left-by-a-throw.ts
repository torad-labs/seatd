import { expect, onTestFinished, test } from "bun:test";
import { makeHome } from "./_harness.ts";
import { identityOf, isRunning, startRealHolder } from "./_real-holder.ts";

/*
 * Run only by holder-ends-with-test.e2e.test.ts, as a `bun test` of its own: a test that starts a real holder and
 * throws before it stops it, as a test whose setup fails after its holder started does. It prints the holder's
 * identity so the test that ran it can look for that holder once this run has exited, and, from a cleanup registered
 * after the holder's own, whether the holder's own cleanup ended it. With SEATD_FIXTURE_EARLIER_CLEANUP_FAILS set, a
 * cleanup registered before the holder's fails, which keeps Bun from running the holder's own, and the one that
 * removes its home with it: it prints the home's folder so the test that ran it can remove that.
 */

const isEarlierCleanupFailing = Bun.env.SEATD_FIXTURE_EARLIER_CLEANUP_FAILS === "1";

test("starts a holder and throws before it stops the holder", async () => {
  const home = await makeHome();
  process.stdout.write(`home ${home.dir}\n`);
  if (isEarlierCleanupFailing) {
    onTestFinished((): never => {
      throw new Error("an earlier cleanup failed");
    });
  }
  const holder = await startRealHolder(home.rootDir);
  onTestFinished(home.remove);
  process.stdout.write(`holder ${identityOf(holder.pid) ?? "unknown"}\n`);
  onTestFinished(async (): Promise<void> => {
    process.stdout.write(
      `after its own cleanup the holder is running: ${String(await isRunning(holder.pid))}\n`,
    );
  });
  // A setup step that fails after the holder started, before the test would stop it: this test fails by design.
  expect((): never => {
    throw new Error("setup failed after the holder started");
  }).not.toThrow();
});
