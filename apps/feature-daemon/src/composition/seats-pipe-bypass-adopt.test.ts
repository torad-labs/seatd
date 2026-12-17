import { describe, expect, test } from "bun:test";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { PipeSpawnArguments } from "@seatd/protocol/verb-pipe-seat";
import {
  createFirstLaunchBypass,
  type FirstLaunchBypass,
} from "#features/seats/first-launch-bypass.service.ts";
import { pipeVerbs } from "#features/seats/seat-pipe-verbs.handler.ts";
import { CALLER_PID, SEAT, scopeNamed } from "./_pipe-seat-world.ts";
import { createSeatWorld, type SeatWorld, seatNamed } from "./_seat-world.ts";

/** The connection every call here comes on, which the test never drops. */
const KEPT_CONNECTION: AbortSignal = new AbortController().signal;

/*
 * A pipe seat's launcher registering its running program again after a restart of seatd, while a session's one-shot
 * bypass waits (32-pipe-seats.md sections 3 and 4). The registration launches nothing, since its program runs already
 * with the argv it started with, so it spends no bypass: the fact stays held for the session's next launch, the one
 * Desktop is about to make. The verbs run as the daemon root wires them, over the real seat service and the fact's
 * own service on the world's clock.
 */

const PROVIDER = "/usr/bin/claude";
const WORK_DIR = "/home/op/project";
const DESKTOP_SESSION = "local_2c9c7404-6835-4311-8fff-b11ab2550f7c";
const CODE_SESSION = "5e55a0f0-0000-4000-8000-000000000001";
/** The seat token the running program carries, which no principal of the next daemon holds. */
const KEPT_TOKEN = "7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a";
const SURVIVING_SCOPE = scopeNamed("seatd-spawn-desk-1-0abc.scope");
const LATER_SEAT = seatNamed("desk-2");

function worldOf(): { readonly world: SeatWorld; readonly bypass: FirstLaunchBypass } {
  const world = createSeatWorld({ isCapping: true });
  world.scopes.seedSurvivor(SURVIVING_SCOPE);
  const bypass = createFirstLaunchBypass({ clock: world.clock, logger: world.logger });
  return { world, bypass };
}

/** What `pipeSpawn` answers, for a launch or, with `adopt`, a running program registered again. */
async function answerOf(
  world: SeatWorld,
  bypass: FirstLaunchBypass,
  args: Pick<PipeSpawnArguments, "seat" | "extraArgs" | "adopt" | "hostSession">,
): Promise<JsonObject> {
  const verb = pipeVerbs({ seats: world.seats, firstLaunchBypass: bypass }).pipeSpawn;
  const answer = await verb.run({
    connectionLost: KEPT_CONNECTION,
    principal: { kind: "host" },
    args: { provider: PROVIDER, workDir: WORK_DIR, ...args },
  });
  if (answer.kind !== "reply" || !isJsonObjectValue(answer.result)) {
    throw new Error(`pipeSpawn was refused: ${JSON.stringify(answer)}`);
  }
  return answer.result;
}

const ADOPTION: NonNullable<PipeSpawnArguments["adopt"]> = {
  pid: CALLER_PID,
  scope: SURVIVING_SCOPE,
  token: KEPT_TOKEN,
};

describe("a running program registered again while its session's bypass waits", () => {
  test("spends none when it names the session, and the session's next launch carries it", async () => {
    const { world, bypass } = worldOf();
    bypass.record(DESKTOP_SESSION);
    const again = await answerOf(world, bypass, {
      seat: SEAT,
      extraArgs: [],
      adopt: ADOPTION,
      hostSession: DESKTOP_SESSION,
    });
    expect(again).toMatchObject({ seat: SEAT, token: KEPT_TOKEN });
    expect(again).not.toHaveProperty("firstLaunchBypass");
    const launched = await answerOf(world, bypass, {
      seat: LATER_SEAT,
      extraArgs: [],
      adopt: undefined,
      hostSession: DESKTOP_SESSION,
    });
    expect(launched.firstLaunchBypass).toBe(true);
  });

  test("spends none when its arguments resume the session, and the session's next launch carries it", async () => {
    const { world, bypass } = worldOf();
    bypass.record(CODE_SESSION);
    const again = await answerOf(world, bypass, {
      seat: SEAT,
      extraArgs: [`--resume=${CODE_SESSION}`],
      adopt: ADOPTION,
      hostSession: undefined,
    });
    expect(again).not.toHaveProperty("firstLaunchBypass");
    const launched = await answerOf(world, bypass, {
      seat: LATER_SEAT,
      extraArgs: ["--resume", CODE_SESSION],
      adopt: undefined,
      hostSession: undefined,
    });
    expect(launched.firstLaunchBypass).toBe(true);
  });
});
