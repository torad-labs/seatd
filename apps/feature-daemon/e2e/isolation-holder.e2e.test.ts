import { expect, setDefaultTimeout, test } from "@seatd/host/_seated-tests";
import { LONG_TEST_TIMEOUT_MS } from "./_cli.ts";
import { unwrap } from "./_harness.ts";
import { cleaned, cli, configure, resource, settings } from "./_isolation.ts";
import { bootPlainDaemon, type PlainDaemon, plainPlace, removePlace } from "./_plain-daemon.ts";
import { startRealHolder, waitUntil } from "./_real-holder.ts";

setDefaultTimeout(LONG_TEST_TIMEOUT_MS);
const seat = "held";
for (const mode of ["ephemeral", "openshell"]) {
  test(`real holder preserves the same ${mode} generation across handover and crash`, async () => {
    const place = await plainPlace("private");
    const holder = await startRealHolder(place.root);
    let daemon: PlainDaemon | undefined;
    try {
      await configure(place);
      const env = { ...settings(), ...Object.fromEntries([["SEATD_TERMINAL_HOLDER", "on"]]) };
      const first = await bootPlainDaemon(place, env);
      daemon = first;
      const launch = ["isolate", "launch", seat, "--mode", mode];
      if (mode === "openshell") {
        launch.push("--profile", "locked", "--", "guest-only");
      } else {
        launch.push("--", "/bin/cat");
      }
      await cli(first, launch);
      if (mode === "openshell") {
        await waitUntil(async () => (await resource(first, seat)).hasConfirmedProviderReadiness, "ready");
      }
      await cli(first, ["rename", seat, "alias"]);
      const original = await resource(first, seat);
      await first.close();
      const second = await bootPlainDaemon(place, env);
      daemon = second;
      expect((await resource(second, seat)).resourceId).toBe(original.resourceId);
      expect(await cli(second, ["seatInfo", "alias"])).toContain(original.resourceId);
      await second.kill();
      const third = await bootPlainDaemon(place, env);
      daemon = third;
      expect((await resource(third, "alias")).episodeId).toBe(original.episodeId);
      expect(await cli(third, ["seatInfo", "alias"])).toContain(original.resourceId);
      unwrap(await third.host.write({ seat, bytes: "input\r" }));
      if (mode === "ephemeral") {
        await cli(third, ["stop", "alias"]);
      }
      await cleaned(third, seat, "reclaimed");
    } finally {
      await daemon?.close();
      await holder.stop();
      await removePlace(place);
    }
  });
}

test("a crashed daemon with no holder retires a stranded workspace before serving", async () => {
  const firstPlace = await plainPlace("private");
  let daemon: PlainDaemon | undefined;
  try {
    daemon = await bootPlainDaemon(firstPlace, settings());
    await cli(daemon, ["isolate", "launch", seat, "--mode", "ephemeral", "--", "/bin/cat"]);
    const original = await resource(daemon, seat);
    await daemon.kill();
    daemon = await bootPlainDaemon(firstPlace, settings());
    await cleaned(daemon, seat, "reclaimed");
    expect((await resource(daemon, seat)).resourceId).toBe(original.resourceId);
  } finally {
    await daemon?.close();
    await removePlace(firstPlace);
  }
});
