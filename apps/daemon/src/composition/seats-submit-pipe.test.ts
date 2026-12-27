import { expect, test } from "bun:test";
import type { VerbReply } from "@seatd/protocol/verb-reply.types";
import { builtInProfileOf } from "#features/harnesses/configured-profile.policy.ts";
import type { HarnessProfile } from "#features/harnesses/harness.types.ts";
import { PIPE_HOLD_MS } from "#features/seats/seat-pipe-input.service.ts";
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
/** Far below the 5 s a quiesce waits for the calls that run. */
const ENDS_WITHIN_MS = 500;

/** Lets the promises able to run take their turn, so a wait sets its timer before the clock moves. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < SETTLE_TURNS; turn += 1) {
    await Promise.resolve();
  }
}

interface Rig {
  readonly world: SeatWorld;
  submit(connectionLost?: AbortSignal): Promise<VerbReply>;
  /** The launcher begins to replace the seat's program, or gives the replacement up. */
  replacing(isBeginning: boolean): void;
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
  const verbs = submitVerbs({
    seats,
    submit: createServerSubmit({ seats, submit, seatInput, harnessOf }, clock),
  });
  return {
    world,
    submit: (connectionLost = new AbortController().signal) =>
      verbs.submit.run({
        principal: { kind: "host" },
        args: { seat: SEAT, text: WORDS },
        connectionLost,
      }),
    replacing: (isBeginning: boolean): void => {
      if (isBeginning) {
        seats.pipes.inputs.beganReplacing(SEAT, plan.token, {});
      } else {
        seats.pipes.inputs.clearedReplacing(SEAT, plan.token);
      }
    },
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
  rig.world.clock.advance(PIPE_FIRST_TARGET_WAIT_MS + 1);
  const { id, line } = await handedTurn(rig);
  expect(JSON.parse(line)).toMatchObject({ type: "user", message: { content: WORDS } });
  void rig.asks({ written: id }).catch(reportError);
  expect(await submitting).toMatchObject({ kind: "reply", result: { submitted: true, attempts: 1 } });
});

/** Something that has the launcher busy as a turn is submitted: what begins it, and what ends it. */
const BUSY: Readonly<Record<string, (rig: Rig) => Promise<{ submitting: Promise<VerbReply>; end(): void }>>> =
  {
    "another line in its slot": async (rig: Rig) => {
      const { inputs } = rig.world.seats.pipes;
      const handing = handedTurn(rig);
      const other = inputs.offer(SEAT, "{}", { session: inputs.sessionOf(SEAT) });
      const { id } = await handing;
      const submitting = rig.submit();
      await settle();
      return {
        submitting,
        end: (): void => {
          void rig.asks({ written: id }).catch(reportError);
          void other.catch(reportError);
        },
      };
    },
    "a program being replaced": async (rig: Rig) => {
      const asked = rig.asks({ written: undefined });
      rig.replacing(true);
      await asked;
      const submitting = rig.submit();
      await settle();
      return { submitting, end: (): void => rig.replacing(false) };
    },
    "the turn handed back once": async (rig: Rig) => {
      const handing = handedTurn(rig);
      const submitting = rig.submit();
      const { id: unwritten } = await handing;
      return {
        submitting,
        end: (): void => {
          const unwrittenReason = "the session is switching models";
          void rig.asks({ written: undefined, unwritten, unwrittenReason }).catch(reportError);
        },
      };
    },
  };

test("a turn that waits for its launcher is refused at the quiesce, saying nothing was sent", async () => {
  for (const isReplacing of [false, true]) {
    const rig = await rigged();
    if (isReplacing) {
      const asked = rig.asks({ written: undefined });
      rig.replacing(true);
      await asked;
    }
    const submitting = rig.submit();
    await settle();
    rig.world.seats.endWaits();
    await settle();
    rig.world.clock.advance(ENDS_WITHIN_MS);
    const answer = await submitting;
    expect(answer.kind === "refused" && answer.failure.reason, String(isReplacing)).toContain(
      "nothing was sent",
    );
  }
});

test("a turn submitted while its launcher is busy is offered again, and goes in once the launcher is free", async () => {
  for (const [why, begin] of Object.entries(BUSY)) {
    const rig = await rigged();
    const { submitting, end } = await begin(rig);
    end();
    await settle();
    const handing = handedTurn(rig);
    rig.world.clock.advance(PIPE_HOLD_MS - 1);
    const { id, line } = await handing;
    expect(JSON.parse(line), why).toMatchObject({ message: { content: WORDS } });
    void rig.asks({ written: id }).catch(reportError);
    expect(await submitting, why).toMatchObject({ kind: "reply", result: { submitted: true } });
  }
});

test("disconnect withdraws a submit before pickup, including a line already offered", async () => {
  for (const hasAsked of [false, true]) {
    const rig = await rigged();
    if (hasAsked) {
      const previous = rig.asks({ written: undefined });
      rig.world.clock.advance(PIPE_HOLD_MS);
      await previous;
    }
    const caller = new AbortController();
    const submitting = rig.submit(caller.signal);
    await settle();
    caller.abort();
    const reply = await submitting;
    expect(reply.kind === "refused" && reply.failure.reason).toContain("nothing was sent");
    const next = rig.asks({ written: undefined });
    rig.world.clock.advance(PIPE_HOLD_MS);
    expect(await next).toEqual({ ok: true, value: undefined });
  }
});

test("a handed line without a receipt is never reoffered", async () => {
  const rig = await rigged();
  const submitting = rig.submit();
  await handedTurn(rig);
  rig.world.clock.advance(PIPE_FIRST_TARGET_WAIT_MS);
  expect(await submitting).toMatchObject({ kind: "reply", result: { submitted: false, attempts: 1 } });
  const next = rig.asks({ written: undefined });
  rig.world.clock.advance(PIPE_HOLD_MS);
  expect(await next).toEqual({ ok: true, value: undefined });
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
