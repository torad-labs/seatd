import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { SHUTDOWN_DEADLINE_MS } from "#features/daemon/daemon.types.ts";
import { createCleanups } from "./_cleanups.ts";
import { drive } from "./_harness.ts";

const cleanups = createCleanups();
afterEach(cleanups.runAll);

test("the shutdown deadline remains armed through disposal after either a graceful stop or a crash", async () => {
  for (const [end, code] of [
    ["SIGTERM", 0],
    ["crash", 1],
  ] as const) {
    const daemon = await cleanups.startDaemon();
    daemon.host.close();
    if (end === "SIGTERM") {
      daemon.root.signals.raise("SIGTERM");
    } else {
      daemon.root.signals.fail(new Error("e2e crash"));
    }
    expect(await drive(daemon.root, daemon.exited), end).toBe(code);
    expect(daemon.root.deadline.isPassed(), end).toBe(false);
    daemon.root.clock.advance(SHUTDOWN_DEADLINE_MS);
    expect(daemon.root.deadline.isPassed(), end).toBe(true);
    await daemon.root.deadline.passed;
  }
});
