import { expect, test } from "bun:test";
import { createProcessFactsMemory } from "@seatd/host/process-facts.memory";
import type { ProcessSpec } from "#features/seats/seat-launcher.port.ts";
import { endingTerminal } from "../extensions/fleet/managed-terminal.service.ts";
import { createSeatWorld, type SeatWorld, seatNamed, spawnRequest, until } from "./_seat-world.ts";

/* A managed session's terminal ends with its launcher, over the real seat service, at moments no host gives on request. */

const TURNS = 50;
const SOURCE = "source-1";
const SESSION: Parameters<typeof endingTerminal>[1] = {
  seat: seatNamed("writer"),
  source: SOURCE,
  adapter: "terminal",
  request: {
    op: "launch",
    launchKey: "key",
    session: "run:writer",
    seat: "writer",
    template: { id: "t", workspace: "shared", cwd: "/tmp", argv: ["claude"], adapter: "terminal" },
  },
};

/** The spec any seat of the world was started with: a launcher of the world's takes no other look at it. */
async function someSpec(world: SeatWorld): Promise<ProcessSpec> {
  await world.seats.spawn(spawnRequest("other"));
  const [started] = world.launcher.processes;
  if (started === undefined) {
    throw new Error("the world started nothing");
  }
  return started.spec;
}

/** What is sent to a terminal labelled `label` that is still starting when its session's launcher ends. */
async function sentTo(label: string): Promise<readonly string[]> {
  const world = createSeatWorld();
  const { seats, launcher, logger } = world;
  const deps = { features: { seats }, io: { facts: createProcessFactsMemory(), logger } };
  await endingTerminal(deps, SESSION, launcher).spawn(await someSpec(world));
  const session = launcher.processes.at(-1);
  const held = launcher.holdNextSpawn();
  const starting = seats.spawn(spawnRequest("writer-tty", { episodeLabel: label }));
  await until(() => seats.summary(seatNamed("writer-tty")) !== undefined);
  session?.exit({ code: undefined, signal: "SIGKILL" });
  for (let turn = 0; turn < TURNS; turn += 1) {
    await Promise.resolve();
  }
  held.answer();
  if (!(await starting).ok) {
    throw new Error("the terminal did not start");
  }
  for (let turn = 0; turn < TURNS; turn += 1) {
    await Promise.resolve();
  }
  return launcher.processes.at(-1)?.signals ?? [];
}

test("a terminal still starting when its session's launcher ends is ended once it has started", async () => {
  expect(await sentTo(SOURCE)).not.toEqual([]);
});

test("one of its name that is not the session's is left alone", async () => {
  expect(await sentTo("source-2")).toEqual([]);
});
