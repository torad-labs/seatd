import { expect, test } from "bun:test";
import { readPipeModelSwitches } from "@seatd/protocol/verb-pipe-model-switches";
import { createFirstLaunchBypass } from "#features/seats/first-launch-bypass.service.ts";
import { pipeVerbs } from "#features/seats/seat-pipe-verbs.handler.ts";
import { AGY_PREFIX, CLAUDE, fixtureWithFamilies, newHome, seatdPipe } from "./_model-switch-homes.ts";
import { createSeatWorld } from "./_seat-world.ts";

test("a live route query sees Splice edits without a new seat or a daemon reload", async () => {
  const home = await newHome();
  const row = { family: "antigravity", harness: "antigravity", enabled: true };
  await home.writeMap(await fixtureWithFamilies([row]));
  const source = await home.source();
  const world = createSeatWorld({
    pipeModelSwitchOf: (path: typeof CLAUDE) => source.planSwitchesOf(path).modelSwitch,
    pipeModelSwitchesOf: (path: typeof CLAUDE) => source.planSwitchesOf(path).modelSwitches,
  });
  const firstLaunchBypass = createFirstLaunchBypass({ clock: world.clock, logger: world.logger });
  const { pipeModelSwitches } = pipeVerbs({ seats: world.seats, firstLaunchBypass });
  async function current(): Promise<ReturnType<typeof readPipeModelSwitches>> {
    const answer = await pipeModelSwitches.run({
      connectionLost: new AbortController().signal,
      principal: { kind: "host" },
      args: { provider: CLAUDE },
    });
    if (answer.kind !== "reply") {
      throw new Error("route query refused");
    }
    return readPipeModelSwitches(answer.result);
  }
  const enabled = { ok: true as const, value: [seatdPipe(home, { mode: "--agy", prefix: AGY_PREFIX })] };
  expect(await current()).toEqual(enabled);
  await home.writeMap(await fixtureWithFamilies([{ ...row, enabled: false }]));
  expect(await current()).toEqual({ ok: true, value: [] });
  await home.writeMap(await fixtureWithFamilies([row]));
  expect(await current()).toEqual(enabled);
  expect(world.seats.list()).toHaveLength(0);
});
