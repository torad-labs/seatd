import { describe, expect, test } from "bun:test";
import { isJsonObjectValue, rawField } from "@seatd/protocol/field-readers";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import {
  createFirstLaunchBypass,
  type FirstLaunchBypass,
  PENDING_BYPASS_TTL_MS,
} from "#features/seats/first-launch-bypass.service.ts";
import { pipeVerbs } from "#features/seats/seat-pipe-verbs.handler.ts";
import { CALLER_PID, planned, SEAT } from "./_pipe-seat-world.ts";
import { createSeatWorld, type SeatWorld, seatNamed } from "./_seat-world.ts";

/** The connection every call here comes on, which the test never drops. */
const KEPT_CONNECTION: AbortSignal = new AbortController().signal;

/*
 * A pipe launch that matches a session's one-shot bypass (32-pipe-seats.md section 3): the plan the verb
 * answers carries `firstLaunchBypass`, the fact is spent at the plan, and no other launch carries it. The
 * verbs run as the daemon root wires them, over the real seat service and the fact's own service on the
 * world's clock.
 */

const OTHER_SEAT = seatNamed("desk-2");
const PROVIDER = "/usr/bin/claude";
const WORK_DIR = "/home/op/project";
/** Claude Desktop's id for the Code session that started the launcher, and the id a `--resume` names. */
const DESKTOP_SESSION = "local_2c9c7404-6835-4311-8fff-b11ab2550f7c";
const CODE_SESSION = "5e55a0f0-0000-4000-8000-000000000001";

function worldOf(): { readonly world: SeatWorld; readonly bypass: FirstLaunchBypass } {
  const world = createSeatWorld({ isCapping: true });
  const bypass = createFirstLaunchBypass({ clock: world.clock, logger: world.logger });
  return { world, bypass };
}

/** What a launch is asked with: the seat it names, the program's arguments, and the caller's host session. */
interface PipeAsk {
  readonly seat: ReturnType<typeof seatNamed>;
  readonly extraArgs: readonly string[];
  readonly hostSession?: string;
}

/** The plan `pipeSpawn` answers for a launch, its seat's process reported started so the seat comes up. */
async function planOf(world: SeatWorld, bypass: FirstLaunchBypass, ask: PipeAsk): Promise<JsonObject> {
  const { seat, extraArgs, hostSession } = ask;
  const verb = pipeVerbs({ seats: world.seats, firstLaunchBypass: bypass }).pipeSpawn;
  const answer = await verb.run({
    connectionLost: KEPT_CONNECTION,
    principal: { kind: "host" },
    args: {
      seat,
      provider: PROVIDER,
      workDir: WORK_DIR,
      extraArgs: [...extraArgs],
      adopt: undefined,
      hostSession,
    },
  });
  if (answer.kind !== "reply") {
    throw new Error(`pipeSpawn was refused: ${JSON.stringify(answer.failure)}`);
  }
  if (!isJsonObjectValue(answer.result)) {
    throw new Error("pipeSpawn answered a plan that is no object");
  }
  const result: JsonObject = answer.result;
  const token = rawField(result, "token");
  if (typeof token !== "string") {
    throw new Error("pipeSpawn answered a plan with no token");
  }
  world.pids.run(CALLER_PID);
  const report = world.seats.pipes.report(seat, {
    token,
    event: { kind: "started", pid: CALLER_PID },
  });
  if (!report.ok) {
    throw new Error(`the seat's process was not taken: ${report.error}`);
  }
  return result;
}

describe("a pipe launch's plan under a pending bypass", () => {
  test("carries firstLaunchBypass when the launch's hostSession is the session, and only the once", async () => {
    const { world, bypass } = worldOf();
    bypass.record(DESKTOP_SESSION);
    const first = await planOf(world, bypass, { seat: SEAT, extraArgs: [], hostSession: DESKTOP_SESSION });
    expect(first.firstLaunchBypass).toBe(true);
    const second = await planOf(world, bypass, {
      seat: OTHER_SEAT,
      extraArgs: [],
      hostSession: DESKTOP_SESSION,
    });
    expect(second).not.toHaveProperty("firstLaunchBypass");
  });

  test("carries it when the launch's own arguments resume the session with `--resume=<id>`", async () => {
    const { world, bypass } = worldOf();
    bypass.record(CODE_SESSION);
    const first = await planOf(world, bypass, {
      seat: SEAT,
      extraArgs: ["--verbose", `--resume=${CODE_SESSION}`],
    });
    expect(first.firstLaunchBypass).toBe(true);
    const second = await planOf(world, bypass, { seat: OTHER_SEAT, extraArgs: [`--resume=${CODE_SESSION}`] });
    expect(second).not.toHaveProperty("firstLaunchBypass");
  });

  test("carries it when the launch resumes the session in two words, `--resume <id>`", async () => {
    const { world, bypass } = worldOf();
    bypass.record(CODE_SESSION);
    const first = await planOf(world, bypass, { seat: SEAT, extraArgs: ["--resume", CODE_SESSION] });
    expect(first.firstLaunchBypass).toBe(true);
    const second = await planOf(world, bypass, { seat: OTHER_SEAT, extraArgs: ["--resume", CODE_SESSION] });
    expect(second).not.toHaveProperty("firstLaunchBypass");
  });

  test("carries it on no launch that names another session, and the fact stays held", async () => {
    const { world, bypass } = worldOf();
    bypass.record(CODE_SESSION);
    const first = await planOf(world, bypass, { seat: SEAT, extraArgs: [], hostSession: DESKTOP_SESSION });
    expect(first).not.toHaveProperty("firstLaunchBypass");
    const second = await planOf(world, bypass, { seat: OTHER_SEAT, extraArgs: [`--resume=${CODE_SESSION}`] });
    expect(second.firstLaunchBypass).toBe(true);
  });
});

describe("a pipe launch's plan while the fact lapses or is absent", () => {
  test("carries it on no launch while nothing was recorded", async () => {
    const { world, bypass } = worldOf();
    const plan = await planOf(world, bypass, { seat: SEAT, extraArgs: [], hostSession: DESKTOP_SESSION });
    expect(plan).not.toHaveProperty("firstLaunchBypass");
    expect(plan.argv).toBeInstanceOf(Array);
  });

  test("lapses while a launch that matches never comes, under the daemon's own clock", async () => {
    const { world, bypass } = worldOf();
    bypass.record(CODE_SESSION);
    world.clock.advance(PENDING_BYPASS_TTL_MS);
    const plan = await planOf(world, bypass, { seat: SEAT, extraArgs: [`--resume=${CODE_SESSION}`] });
    expect(plan).not.toHaveProperty("firstLaunchBypass");
  });

  test("leaves a plain plan's other fields as a launch without one answers them", async () => {
    const { world, bypass } = worldOf();
    bypass.record(DESKTOP_SESSION);
    const bypassed = await planOf(world, bypass, { seat: SEAT, extraArgs: [], hostSession: DESKTOP_SESSION });
    const plain = await planned(world, { seat: seatNamed("desk-3") });
    expect(bypassed.seat).toBe(SEAT);
    expect(plain.plan.seat).toBe(seatNamed("desk-3"));
    expect(Object.keys(bypassed).filter((key) => !(key in plain.plan))).toEqual(["firstLaunchBypass"]);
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
