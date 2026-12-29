import { describe, expect, test } from "bun:test";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { PipeSpawnArguments } from "@seatd/protocol/verb-pipe-seat";
import {
  createFirstLaunchBypass,
  type FirstLaunchBypass,
  PENDING_BYPASS_TTL_MS,
} from "#features/seats/first-launch-bypass.service.ts";
import { pipeVerbs } from "#features/seats/seat-pipe-verbs.handler.ts";
import { scopeNamed, seatNamed } from "#kernel/_seat-names.ts";
import { CALLER_PID, planned, SEAT } from "./_pipe-seat-world.ts";
import { createSeatWorld, KEPT_CONNECTION, type SeatWorld } from "./_seat-world.ts";

/*
 * A pipe launch that matches a session's one-shot bypass: the plan the verb answers carries `firstLaunchBypass`, the
 * fact is spent at the plan, and no other launch carries it. A launcher registering its running program again after a
 * restart of seatd launches nothing, since its program runs already with the argv it started with, so it spends no
 * bypass: the fact stays held for the session's next launch, the one Desktop is about to make. The verbs run as the
 * daemon root wires them, over the real seat service and the fact's own service on the world's clock.
 */

const OTHER_SEAT = seatNamed("desk-2");
const PROVIDER = "/usr/bin/claude";
const WORK_DIR = "/home/op/project";
/** Claude Desktop's id for the Code session that started the launcher, and the id a `--resume` names. */
const DESKTOP_SESSION = "local_2c9c7404-6835-4311-8fff-b11ab2550f7c";
const CODE_SESSION = "5e55a0f0-0000-4000-8000-000000000001";
const SURVIVING_SCOPE = scopeNamed("seatd-spawn-desk-1-0abc.scope");
/** A running program registered again, with the seat token it carries, which no principal of the next daemon holds. */
const ADOPTION: NonNullable<PipeSpawnArguments["adopt"]> = {
  pid: CALLER_PID,
  scope: SURVIVING_SCOPE,
  token: "7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a",
};

function worldOf(): { readonly world: SeatWorld; readonly bypass: FirstLaunchBypass } {
  const world = createSeatWorld({ isCapping: true, maxSeats: 4 });
  const bypass = createFirstLaunchBypass({ clock: world.clock, logger: world.logger });
  return { world, bypass };
}

/** What `pipeSpawn` is asked with: the seat, its program's arguments, and the caller's host session, if it has one. */
interface PipeAsk {
  readonly seat: ReturnType<typeof seatNamed>;
  readonly extraArgs: readonly string[];
  readonly hostSession?: string | undefined;
  /** The running program registered again, in place of a launch. */
  readonly adopt?: PipeSpawnArguments["adopt"];
}

/** What `pipeSpawn` answers a launch, or a running program registered again. */
async function answerOf(world: SeatWorld, bypass: FirstLaunchBypass, ask: PipeAsk): Promise<JsonObject> {
  const verb = pipeVerbs({ seats: world.seats, firstLaunchBypass: bypass }).pipeSpawn;
  const answer = await verb.run({
    connectionLost: KEPT_CONNECTION,
    principal: { kind: "host" },
    args: {
      seat: ask.seat,
      provider: PROVIDER,
      workDir: WORK_DIR,
      extraArgs: ask.extraArgs,
      adopt: ask.adopt,
      hostSession: ask.hostSession,
    },
  });
  if (answer.kind !== "reply" || !isJsonObjectValue(answer.result)) {
    throw new Error(`pipeSpawn answered no plan: ${JSON.stringify(answer)}`);
  }
  return answer.result;
}

/** The plan `pipeSpawn` answers for a launch, its seat's process reported started so the seat comes up. */
async function planOf(world: SeatWorld, bypass: FirstLaunchBypass, ask: PipeAsk): Promise<JsonObject> {
  const result = await answerOf(world, bypass, ask);
  const { token } = result;
  if (typeof token !== "string") {
    throw new Error("pipeSpawn answered a plan with no token");
  }
  world.pids.run(CALLER_PID);
  const report = world.seats.pipes.report(ask.seat, {
    token,
    event: { kind: "started", pid: CALLER_PID },
  });
  if (!report.ok) {
    throw new Error(`the seat's process was not taken: ${report.error}`);
  }
  return result;
}

test("a launch consumes only its own session's pending bypass and never grants it twice", async () => {
  const desktop = { hostSession: DESKTOP_SESSION, extraArgs: [] };
  const equals = { extraArgs: [`--resume=${CODE_SESSION}`] };
  const separate = { extraArgs: ["--resume", CODE_SESSION] };
  for (const [label, id, other, firstAsk, repeat] of [
    ["host session", DESKTOP_SESSION, equals, desktop, desktop],
    ["equals", CODE_SESSION, desktop, { extraArgs: ["--verbose", ...equals.extraArgs] }, equals],
    ["separate", CODE_SESSION, desktop, separate, separate],
  ] as const) {
    const { world, bypass } = worldOf();
    bypass.record(id);
    const unrelated = await planOf(world, bypass, { seat: seatNamed("other"), ...other });
    expect(unrelated, label).not.toHaveProperty("firstLaunchBypass");
    const first = await planOf(world, bypass, { seat: SEAT, ...firstAsk });
    const second = await planOf(world, bypass, { seat: OTHER_SEAT, ...repeat });
    expect(first.firstLaunchBypass, label).toBe(true);
    expect(second, label).not.toHaveProperty("firstLaunchBypass");
    const plain = await planned(world, { seat: seatNamed("desk-3") });
    expect(first.seat, label).toBe(SEAT);
    expect(plain.plan.seat, label).toBe(seatNamed("desk-3"));
    expect(
      Object.keys(first).filter((key) => !(key in plain.plan)),
      label,
    ).toEqual(["firstLaunchBypass"]);
  }
});

test("registering a running program cannot consume a session's pending first-launch bypass", async () => {
  for (const [session, hostSession, adoptionArgs, launchArgs] of [
    [DESKTOP_SESSION, DESKTOP_SESSION, [], []],
    [CODE_SESSION, undefined, [`--resume=${CODE_SESSION}`], ["--resume", CODE_SESSION]],
  ] as const) {
    const { world, bypass } = worldOf();
    world.scopes.seedSurvivor(SURVIVING_SCOPE);
    bypass.record(session);
    const again = await answerOf(world, bypass, {
      seat: SEAT,
      extraArgs: adoptionArgs,
      adopt: ADOPTION,
      hostSession,
    });
    expect(again, session).toMatchObject({ seat: SEAT, token: ADOPTION.token });
    expect(again, session).not.toHaveProperty("firstLaunchBypass");
    const launched = await answerOf(world, bypass, { seat: OTHER_SEAT, extraArgs: launchArgs, hostSession });
    expect(launched.firstLaunchBypass, session).toBe(true);
  }
});

describe("a pipe launch's plan while the fact lapses or is absent", () => {
  test("a new plan has no bypass before it is recorded or after the record expires", async () => {
    const { world, bypass } = worldOf();
    const plan = await planOf(world, bypass, { seat: SEAT, extraArgs: [], hostSession: DESKTOP_SESSION });
    expect(plan).not.toHaveProperty("firstLaunchBypass");
    expect(plan.argv).toBeInstanceOf(Array);
    bypass.record(CODE_SESSION);
    world.clock.advance(PENDING_BYPASS_TTL_MS);
    const expired = await planOf(world, bypass, {
      seat: OTHER_SEAT,
      extraArgs: [`--resume=${CODE_SESSION}`],
    });
    expect(expired).not.toHaveProperty("firstLaunchBypass");
  });

  test("forwards custom bypassArgs when the launched provider's profile declares them", async () => {
    const world = createSeatWorld({ isCapping: true });
    const bypass = createFirstLaunchBypass({
      clock: world.clock,
      logger: world.logger,
      profileOf: (
        _provider: string,
        args: readonly string[],
      ): { readonly declaredSession: string | undefined; readonly bypassArgs: readonly string[] } => {
        const flagIndex = args.indexOf("--session");
        let declaredSession: string | undefined;
        if (flagIndex >= 0) {
          declaredSession = args[flagIndex + 1];
        }
        return { declaredSession, bypassArgs: ["--no-confirm"] };
      },
    });
    bypass.record(CODE_SESSION);
    const plan = await planOf(world, bypass, { seat: SEAT, extraArgs: ["--session", CODE_SESSION] });
    expect(plan.firstLaunchBypass).toBe(true);
    expect(plan.bypassArgs).toEqual(["--no-confirm"]);
  });
});
