import { expect, test } from "bun:test";
import type { VerbReply } from "@seatd/protocol/verb-reply.types";
import { builtInProfileOf } from "#features/harnesses/configured-profile.policy.ts";
import type { HarnessProfile } from "#features/harnesses/harness.types.ts";
import type { PipeAsk } from "#features/seats/seat-pipe-input.types.ts";
import { PIPE_FIRST_TARGET_WAIT_MS } from "#features/seats/seat-pipe-input-targets.service.ts";
import { submitVerbs } from "#features/submit/submit-verbs.handler.ts";
import { SEAT, started } from "./_pipe-seat-world.ts";
import { createSeatWorld, type SeatWorld } from "./_seat-world.ts";
import { createServerSubmit } from "./pipe-turn-submit.ts";
import { createSeatSubmit } from "./seat-bridges.ts";

/*
 * `submit` on a pipe seat (32-pipe-seats.md): the seat has no screen to type into, so its launcher is handed the turn
 * as the line its program reads as a person's own, as `send-message` hands one. The verb runs over the real seat
 * service and its pipe inputs; the launcher's asks and the clock are the test's.
 */

const LIMITS = { maxAttempts: 3, waitMs: 10, pollMs: 1 };
const WORDS = "ship it";
const CLAUDE = builtInProfileOf("claude");
const SETTLE_TURNS = 20;

/** Lets the promises able to run take their turn, so a wait sets its timer before the clock moves. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < SETTLE_TURNS; turn += 1) {
    await Promise.resolve();
  }
}

interface Rig {
  readonly world: SeatWorld;
  submit(): Promise<VerbReply>;
  asks(
    sent: Pick<PipeAsk, "written" | "unwritten" | "unwrittenReason">,
  ): ReturnType<SeatWorld["seats"]["pipes"]["inputs"]["take"]>;
}

type Ack = Pick<PipeAsk, "written" | "unwritten" | "unwrittenReason">;

async function rigged(profile: HarnessProfile = CLAUDE): Promise<Rig> {
  const world = createSeatWorld({ isCapping: true });
  const { plan } = await started(world);
  const { seats, screens, seatInput, clock } = world;
  const harnessOf = (): HarnessProfile => profile;
  const submit = createSeatSubmit({ seats, screens, seatInput, harnessOf, clock, limits: LIMITS });
  const verbs = submitVerbs({ seats, submit: createServerSubmit({ seats, submit, seatInput, harnessOf }) });
  return {
    world,
    submit: () =>
      verbs.submit.run({
        principal: { kind: "host" },
        args: { seat: SEAT, text: WORDS },
        connectionLost: new AbortController().signal,
      }),
    asks: (sent: Ack): ReturnType<Rig["asks"]> =>
      seats.pipes.inputs.take(SEAT, { token: plan.token, ...sent }),
  };
}

/** The turn the launcher's next ask is handed, and the id it is acknowledged by. */
async function handedTurn(rig: Rig): Promise<{ readonly id: string; readonly line: string }> {
  const taken = await rig.asks({ written: undefined });
  if (!taken.ok || taken.value === undefined) {
    throw new Error("the launcher was handed no line");
  }
  return taken.value;
}

test("a turn submitted before the launcher asks waits for it, goes in once, and is answered submitted", async () => {
  const rig = await rigged();
  const submitting = rig.submit();
  await settle();
  rig.world.clock.advance(PIPE_FIRST_TARGET_WAIT_MS - 1);
  const { id, line } = await handedTurn(rig);
  expect(JSON.parse(line)).toMatchObject({ type: "user", message: { content: WORDS } });
  void rig.asks({ written: id }).catch(reportError);
  expect(await submitting).toMatchObject({ kind: "reply", result: { submitted: true, attempts: 1 } });
});

test("a turn no launcher took is refused with nothing sent, naming the way that waits", async () => {
  const silent = await rigged();
  const unasked = silent.submit();
  await settle();
  silent.world.clock.advance(PIPE_FIRST_TARGET_WAIT_MS);

  const busy = await rigged();
  const asking = handedTurn(busy);
  const handedBack = busy.submit();
  const { id: unwritten } = await asking;
  await busy.asks({ written: undefined, unwritten, unwrittenReason: "the session is switching models" });

  for (const [reply, why] of [
    [await unasked, "never asked for input"],
    [await handedBack, "switching models"],
  ] as const) {
    expect(reply, why).toMatchObject({ kind: "refused", failure: { code: "BACKEND_DENIED" } });
    const reason = reply.kind === "refused" && reply.failure.reason;
    expect(reason, why).toContain(why);
    expect(reason, why).toContain("nothing was sent, and send-message queues a turn");
  }
});

test("a program whose profile names no line for a turn is refused one", async () => {
  const rig = await rigged({ ...CLAUDE, pipeTurn: undefined });
  const submitting = rig.submit();
  void rig.asks({ written: undefined }).catch(reportError);
  expect(await submitting).toMatchObject({
    kind: "refused",
    failure: { reason: expect.stringContaining("names no pipeTurn") },
  });
});
