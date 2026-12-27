import { expect, setDefaultTimeout, test } from "@seatd/host/_seated-tests";
import { LONG_TEST_TIMEOUT_MS } from "./_cli.ts";
import { unwrap } from "./_harness.ts";
import { acceptedGuest, cleaned, cli, configure, resource, settings } from "./_isolation.ts";
import { bootPlainDaemon, type PlainDaemon, plainPlace, removePlace } from "./_plain-daemon.ts";
import { startRealHolder } from "./_real-holder.ts";

setDefaultTimeout(LONG_TEST_TIMEOUT_MS);
const seat = "held";
test("one holder preserves both isolated generations across handover and crash", async () => {
  const place = await plainPlace("private");
  const holder = await startRealHolder(place.root);
  let daemon: PlainDaemon | undefined;
  try {
    await configure(place);
    const env = { ...settings(), ...Object.fromEntries([["SEATD_TERMINAL_HOLDER", "on"]]) };
    const first = await bootPlainDaemon(place, env);
    daemon = first;
    await cli(first, ["isolate", "launch", seat, "--mode", "ephemeral", "--", "/bin/cat"]);
    await cli(first, [
      "isolate",
      "launch",
      "guest",
      "--mode",
      "openshell",
      "--profile",
      "locked",
      "--",
      "guest-only",
    ]);
    await acceptedGuest(first, "guest");
    const held: { name: string; alias: string; original: Awaited<ReturnType<typeof resource>> }[] = [];
    for (const [name, alias] of [
      [seat, "alias"],
      ["guest", "guest-alias"],
    ] as const) {
      await cli(first, ["rename", name, alias]);
      held.push({ name, alias, original: await resource(first, name) });
    }
    await first.close();
    const second = await bootPlainDaemon(place, env);
    daemon = second;
    for (const { name, alias, original } of held) {
      expect((await resource(second, name)).resourceId, name).toBe(original.resourceId);
      expect(await cli(second, ["seatInfo", alias]), name).toContain(original.resourceId);
    }
    await second.kill();
    const third = await bootPlainDaemon(place, env);
    daemon = third;
    for (const { name, alias, original } of held) {
      expect((await resource(third, alias)).episodeId, name).toBe(original.episodeId);
      expect(await cli(third, ["seatInfo", alias]), name).toContain(original.resourceId);
      unwrap(await third.host.write({ seat: name, bytes: "input\r" }));
    }
    await cli(third, ["stop", "alias"]);
    await cleaned(third, seat, "reclaimed");
    await cleaned(third, "guest", "reclaimed");
  } finally {
    await daemon?.close();
    await holder.stop();
    await removePlace(place);
  }
});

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
