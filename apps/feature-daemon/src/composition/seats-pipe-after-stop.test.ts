import { expect, test } from "bun:test";
import { createFirstLaunchBypass } from "#features/seats/first-launch-bypass.service.ts";
import { pipeVerbs } from "#features/seats/seat-pipe-verbs.handler.ts";
import { SEAT, started } from "./_pipe-seat-world.ts";
import { createSeatWorld, until } from "./_seat-world.ts";

/*
 * A pipe seat asked for right after the one of its name was stopped, which has not been seen to end: the launcher is
 * given its plan once it has, instead of being told that the seat it follows still runs.
 */

const KEPT_CONNECTION: AbortSignal = new AbortController().signal;

test("a pipe seat asked for right after a stop gets its plan once the stopped one has ended", async () => {
  const world = createSeatWorld({ isCapping: true });
  const pipe = await started(world);
  expect((await world.seats.kill(SEAT)).ok).toBe(true);
  expect(world.seats.isAlive(SEAT)).toBe(true);

  const firstLaunchBypass = createFirstLaunchBypass({ clock: world.clock, logger: world.logger });
  const asked = pipeVerbs({ seats: world.seats, firstLaunchBypass }).pipeSpawn.run({
    connectionLost: KEPT_CONNECTION,
    principal: { kind: "host" },
    args: {
      provider: "/usr/bin/claude",
      workDir: "/home/op/project",
      seat: SEAT,
      extraArgs: [],
      adopt: undefined,
      hostSession: undefined,
    },
  });
  const exited = {
    token: pipe.plan.token,
    event: { kind: "exited", exit: { code: undefined, signal: "SIGKILL" } },
  } as const;
  world.seats.pipes.report(SEAT, exited);
  // A launcher says its program's exit again when the first word of it may have been lost.
  world.seats.pipes.report(SEAT, exited);

  const answer = await asked;
  expect(answer).toMatchObject({ kind: "reply", result: { seat: SEAT } });
  expect(answer.kind === "reply" && answer.result).not.toMatchObject({ token: pipe.plan.token });
  await until(() => world.seats.isNameHeld(SEAT));
});
