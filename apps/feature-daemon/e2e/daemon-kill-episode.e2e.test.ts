import { ofThisPlatform } from "@seatd/host/_platform-tests";
import { expect, test } from "@seatd/host/_seated-tests";
import { readKillResult } from "@seatd/protocol/verb-results-seat-input";
import { unwrap } from "./_harness.ts";
import { bootPlainDaemon, plainPlace, removePlace } from "./_plain-daemon.ts";
import { isRunning, waitUntil } from "./_real-holder.ts";

test("exact episode Stop ends an owned scope and refuses a PID-scanned scope without touching its child", async () => {
  const place = await plainPlace("private");
  try {
    const daemon = await bootPlainDaemon(place);
    try {
      const { host } = daemon;
      const child = unwrap(await host.spawn({ seat: "sleeper", provider: "/bin/sleep", extraArgs: ["60"] }));
      const row = unwrap(await host.list()).seats.find((seat) => seat.pid === child.pid);
      if (row?.id === undefined) {
        throw new Error("spawned process has no roster episode");
      }
      expect(await isRunning(child.pid)).toBe(true);
      const hasBoundScope = ofThisPlatform({ linux: true, darwin: false });
      expect(
        unwrap(await host.call("killEpisode", { args: { episodeId: row.id }, read: readKillResult }))
          .isKilled,
      ).toBe(hasBoundScope);
      if (hasBoundScope === true) {
        await waitUntil(async () => !(await isRunning(child.pid)), "the disposable sleep to exit");
      }
      expect(await isRunning(child.pid)).toBe(hasBoundScope === false);
    } finally {
      await daemon.close();
    }
  } finally {
    await removePlace(place);
  }
});
