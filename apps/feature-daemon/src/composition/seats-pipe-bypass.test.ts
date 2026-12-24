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
  const world = createSeatWorld({ isCapping: true, maxSeats: 4 });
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
