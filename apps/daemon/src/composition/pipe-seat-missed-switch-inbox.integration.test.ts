import { expect, test } from "bun:test";
import { listenerOf, message } from "#features/messaging/_turn-queue-world.ts";
import { takeLine } from "#features/seats/_pipe-take.ts";
import { PIPE_HOLD_MS } from "#features/seats/seat-pipe-input.service.ts";
import { pipeInboxOf, type Rig, WORDS, withRig } from "./_pipe-inbox-rig.ts";
import {
  askLauncher,
  SECOND_REPLACED_PID,
  TARGET_A,
  TARGET_B,
  TARGET_C,
  takesMessage,
} from "./_pipe-replacing-launcher.ts";
import {
  CALLER_PID,
  HOLDING,
  RESTART,
  registeredWith,
  restartedOver,
  SEAT,
  started,
} from "./_pipe-seat-world.ts";
import { createSeatWorld } from "./_seat-world.ts";

/*
 * A pipe inbox message sent before a replacement seatd was not told of as it began, since it was away or did not
 * answer. The launcher says later which replacement the running conversation began in, so the message goes to the
 * program that took over a conversation that went on, and is refused after a clear.
 */

const SECOND_GENERATION = 2;
/** Long enough without an ask that the seat's launcher counts as gone. */
const LAUNCHER_GONE_WAIT_MS = 30_000;

/** The launcher switched its program twice with no seatd: it says so by registering again, or by its late report. */
const TOLD_LATER: Readonly<
  Record<string, (rig: Rig, conversationSince: number | undefined) => Promise<void>>
> = {
  registering: async (rig: Rig, conversationSince: number | undefined): Promise<void> => {
    await rig.again.next.seats.pipes.again({
      requester: { kind: "host" },
      seat: SEAT,
      pid: SECOND_REPLACED_PID,
      scope: rig.scope,
      token: rig.token,
      replacement: SECOND_GENERATION,
      conversationSince,
    });
  },
  reporting: async (rig: Rig, conversationSince: number | undefined): Promise<void> => {
    const event = { kind: "replaced", pid: SECOND_REPLACED_PID, conversationSince } as const;
    const sent = { token: rig.token, event, replacement: SECOND_GENERATION };
    await Promise.resolve(rig.again.next.seats.pipes.report(SEAT, sent));
  },
};

/** A message is sent to the program seatd last knew, and seatd then hears of the one that runs now. */
async function toldLater(
  rig: Rig,
  route: string,
  conversationSince: number | undefined,
): Promise<{
  readonly caller: ReturnType<typeof listenerOf>;
  readonly inbox: ReturnType<typeof pipeInboxOf>;
}> {
  const inbox = pipeInboxOf(rig);
  const caller = listenerOf();
  const askA = askLauncher(rig, TARGET_A, { replacement: 0 });
  rig.again.next.clock.advance(PIPE_HOLD_MS);
  await askA;
  // The launcher has lost seatd, so the message waits.
  rig.again.next.clock.advance(LAUNCHER_GONE_WAIT_MS);
  inbox.queue.receive(message("m1", WORDS), caller);
  await inbox.settle();
  rig.again.next.pids.run(SECOND_REPLACED_PID);
  rig.again.next.scopes.takeLeader(rig.scope);
  await TOLD_LATER[route]?.(rig, conversationSince);
  return { caller, inbox };
}

test("a message sent before a switch seatd was not told of goes to the program that took over", async () => {
  for (const route of Object.keys(TOLD_LATER)) {
    await withRig(async (rig) => {
      const { inbox } = await toldLater(rig, route, 0);
      const line = await takesMessage(rig, TARGET_C, SECOND_GENERATION, inbox.tick);
      expect(line, route).toContain(WORDS);
    });
  }
});

test("a message sent before a clear seatd was not told of is refused, as is one an older launcher says nothing of", async () => {
  for (const route of Object.keys(TOLD_LATER)) {
    for (const conversationSince of [SECOND_GENERATION, undefined]) {
      await withRig(async (rig) => {
        const { caller, inbox } = await toldLater(rig, route, conversationSince);
        const asking = askLauncher(rig, TARGET_C, { replacement: SECOND_GENERATION });
        await inbox.tick();
        expect(caller.heard.at(-1), route).toMatchObject({
          receipt: "refused",
          detail: expect.stringContaining("original pipe program was replaced"),
        });
        rig.again.next.clock.advance(PIPE_HOLD_MS);
        expect(await asking).toEqual({ ok: true, value: undefined });
      });
    }
  }
});

test("a daemon started since the switch takes what was sent before it for the program that runs, unless a clear came between", async () => {
  for (const [conversationSince, kind] of [
    [0, "target"],
    [1, "gone"],
  ] as const) {
    const first = createSeatWorld({ isCapping: true, holding: HOLDING });
    const seat = await started(first);
    const restarted = await restartedOver(first, RESTART, [seat.scope]);
    const carried = { replacement: 1, conversationSince };
    const { next } = await registeredWith(restarted, { ...seat, pid: CALLER_PID }, carried);
    const { inputs } = next.seats.pipes;
    const asking = takeLine(inputs, {
      seat: SEAT,
      token: seat.plan.token,
      written: undefined,
      ...TARGET_B,
      replacement: 1,
    });
    expect(inputs.targetForGeneration(SEAT, 0).kind).toBe(kind);
    next.clock.advance(PIPE_HOLD_MS);
    await asking;
  }
});
