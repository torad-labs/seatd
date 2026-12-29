import { expect, test } from "bun:test";
import { connected } from "#features/seats/_held-terminals-world.ts";
import { createHeldTerminals, DEFAULT_HOLDING_LIMITS } from "#features/seats/held-terminals.service.ts";
import { seatNamed } from "#kernel/_seat-names.ts";
import { NO_LABELS } from "#kernel/label-map.ts";
import { createSeatWorld, type SeatWorld, spawnRequest } from "./_seat-world.ts";

/*
 * The argv a seat's row shows, which names the harness session the launch resumes only as `{session}`: from its
 * launch, and from its terminal's tag for the next daemon, which takes the seat over.
 */

const SEAT = seatNamed("builder-a");
const SESSION = "5e55a0f0-0000-4000-8000-000000000001";
const RESUMING: readonly string[] = [
  "--resume",
  SESSION,
  `--log=/var/${SESSION}/${SESSION}.log`,
  "--verbose",
];
const SHOWN = ["/usr/bin/claude", "--resume", "{session}", "--log=/var/{session}/{session}.log", "--verbose"];

function shownArgvOf(world: SeatWorld): readonly string[] | undefined {
  return world.seats.summary(SEAT)?.launch?.argv;
}

test("a launch that resumes no session is shown as it was executed", async () => {
  const world = createSeatWorld();
  await world.seats.spawn(spawnRequest(SEAT, { extraArgs: RESUMING }));
  expect(shownArgvOf(world)).toEqual(["/usr/bin/claude", ...RESUMING]);
});

test("a seat's row never names the session its launch resumes, nor does the next daemon's", async () => {
  const world = createSeatWorld();
  await world.seats.spawn(spawnRequest(SEAT, { extraArgs: RESUMING, session: SESSION }));
  expect(shownArgvOf(world)).toEqual(SHOWN);

  // The same launch in the terminal holder, whose tag is all the next daemon knows of it.
  const [launched] = world.launcher.processes;
  if (launched === undefined) {
    throw new Error("the seat launched no process");
  }
  expect(launched.spec.args).toEqual(RESUMING);
  const { holder, holding, clock, logger, processes } = await connected();
  const kept = await holding.launcher.spawn(launched.spec);
  if (!kept.ok) {
    throw new Error(kept.error.reason);
  }
  holding.detach();
  const next = createSeatWorld({
    holding: createHeldTerminals({ holder, clock, logger, processes, limits: DEFAULT_HOLDING_LIMITS }),
  });
  next.episodes.open({
    seat: SEAT,
    provider: "/usr/bin/claude",
    pid: kept.value.pid,
    scope: undefined,
    startedAt: clock.now(),
    label: undefined,
    labels: NO_LABELS,
  });
  await next.seats.takeOver();
  expect(shownArgvOf(next)).toEqual(SHOWN);
});
