import { expect, test } from "bun:test";
import { connected, settle, spawned, terminalOf, type World } from "#features/seats/_held-terminals-world.ts";
import { createHeldTerminals, DEFAULT_HOLDING_LIMITS } from "#features/seats/held-terminals.service.ts";
import type { MemoryTerminal } from "#features/seats/terminal-holder.memory.ts";
import type { EpisodeId } from "#kernel/episode-id.ts";
import { formatSeatId } from "#kernel/seat-id.ts";
import { createSeatWorld, type SeatWorld, seatNamed } from "./_seat-world.ts";

/*
 * A Stop by episode of a seat the terminal holder kept, taken over by a next daemon. The holder's terminal is the
 * evidence: a Stop is true only for a terminal that ended under it, and false, with nothing sent, for one the daemon
 * could only have queued a signal for.
 */

interface Kept {
  readonly episode: EpisodeId;
  readonly terminal: MemoryTerminal;
}

/** Two held seats, the second named as the first's episode ID, taken over by a next daemon that holds the link. */
async function takenOver(): Promise<{ previous: World; world: SeatWorld; target: Kept; legacy: Kept }> {
  const previous = await connected();
  const holding = createHeldTerminals({
    holder: previous.holder,
    clock: previous.clock,
    logger: previous.logger,
    limits: DEFAULT_HOLDING_LIMITS,
    isPidAlive: () => true,
  });
  const world = createSeatWorld({ holding });
  const keep = async (name: string): Promise<Kept> => {
    const { process } = await spawned(previous, name);
    const episode = world.episodes.open({
      seat: seatNamed(name),
      provider: "/usr/bin/claude",
      pid: process.pid,
      scope: undefined,
      startedAt: previous.clock.now(),
      label: undefined,
      labels: {},
    });
    return { episode, terminal: terminalOf(previous, process.pid) };
  };
  const target = await keep("child");
  const legacy = await keep(formatSeatId(target.episode));
  previous.holding.detach();
  await world.seats.takeOver();
  return { previous, world, target, legacy };
}

test("an adopted legacy seat named like another's ID never receives the other episode's Stop", async () => {
  const { world, target, legacy } = await takenOver();

  expect(await world.seats.killEpisode(target.episode)).toBe(true);
  expect(target.terminal.signals).toEqual(["SIGKILL"]);
  expect(target.terminal.exit).toEqual({ code: undefined, signal: "SIGKILL" });
  expect(await world.seats.killEpisode(target.episode)).toBe(false);
  expect(legacy.terminal.signals).toEqual([]);
  expect(legacy.terminal.exit).toBeUndefined();
  expect(world.seats.isAlive(seatNamed(formatSeatId(target.episode)))).toBe(true);
});

test("a held seat whose holder link is down is refused, with no signal sent or queued", async () => {
  const { previous, world, target } = await takenOver();
  previous.holder.isReachable = false;
  previous.holder.dropConnection();
  await settle();

  expect(await world.seats.killEpisode(target.episode)).toBe(false);

  expect(target.terminal.signals).toEqual([]);
  expect(target.terminal.exit).toBeUndefined();
  expect(world.seats.isAlive(seatNamed("child"))).toBe(true);
});
