import { expect, test } from "bun:test";
import { plainPlace, removePlace } from "../../../daemon/e2e/_plain-daemon.ts";
import { replayDirectory } from "../adapters/host-files/program-files.adapter.ts";
import { bootStreamDaemon } from "../composition/_stream-driver-world.ts";
import { withDaemon } from "./daemon-connection.adapter.ts";
import { changed, pause, sleepUntilOrAbort } from "./endpoint-wait.adapter.ts";

const THIRTY_DAYS_MS = 2_592_000_000;
const HOLD_MS = 45;

test("a 30-day wait wakes on file activity or cancellation, not a wrapped one-millisecond timeout", async () => {
  const place = await plainPlace("private");
  const daemon = await bootStreamDaemon(place);
  using folder = replayDirectory();
  const controller = new AbortController();
  const limit = { deadline: Date.now() + THIRTY_DAYS_MS, signal: controller.signal };
  try {
    const marker = Bun.file(`${folder.path}/ready`);
    const observed = changed(folder.path, limit, async () => {
      if (await marker.exists()) {
        return "ready";
      }
    });
    const paused = pause(limit, THIRTY_DAYS_MS);
    const sleeping = sleepUntilOrAbort(limit.deadline, limit.signal);
    const identity = await withDaemon(
      place.root,
      async (client) => {
        await Bun.sleep(HOLD_MS);
        return client.whoami();
      },
      limit,
    );
    expect(identity.ok).toBe(true);
    const writer = Bun.spawn([process.execPath, "-e", 'await Bun.write("ready","ready")'], {
      cwd: folder.path,
    });
    expect(await writer.exited).toBe(0);
    expect(await Promise.race([observed, paused, sleeping])).toBe("ready");
    controller.abort(new Error("cancelled"));
    await expect(paused).rejects.toThrow("cancelled");
    await expect(sleeping).rejects.toThrow("cancelled");
  } finally {
    controller.abort();
    await daemon.close();
    await removePlace(place);
  }
});
