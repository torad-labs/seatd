import { expect, test } from "bun:test";
import { AUTHENTICATED_IDLE_TIMEOUT_MS } from "@seatd/protocol/limits";
import type { PipeControlCapability } from "@seatd/protocol/pipe-control-wire";
import {
  createWorld,
  decodedValueOf,
  expectCommand,
  makeSeat,
  pollLauncher,
  reportOutcome,
} from "./_pipe-control-world.ts";
import type { PipeControlCommandOut } from "./seat-pipe-input.types.ts";

/*
 * `setModel` through sibling Desktop seats: which failures move on to the next sibling and then to the target's own
 * pipe, what the answer says of a Desktop call that may still land, and that the whole switch is answered before the
 * client stops waiting for its reply.
 */

const MODEL = "claude-opus-4-6";
/** More siblings than fit in a client's wait if each took its whole window. */
const MANY_SIBLINGS = 16;
/** How long seatd waits for a Desktop call's outcome once a sibling took it. */
const DESKTOP_WINDOW_MS = 20_000;
/** The longest the target's own switch can take: picked up within 3 s, answered within 35 s. */
const PIPE_SWITCH_WORST_MS = 38_000;

function flush(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

test("a sibling whose launcher just restarted is passed over like one that cannot be reached", async () => {
  const target = makeSeat("target", "local_t");
  const sibA = makeSeat("sib-a", "local_a");
  const sibB = makeSeat("sib-b", "local_b");
  const world = createWorld([target, sibA, sibB]);
  const targetPoll = pollLauncher(world.inputs, target, ["pipe-set-model"]);
  const pollA = pollLauncher(world.inputs, sibA, ["desktop-set-model"]);
  const firstB = pollLauncher(world.inputs, sibB, ["desktop-set-model"]);
  const switched = world.callControl({ seat: target.seat, action: { kind: "setModel", model: MODEL } });
  const toA = await expectCommand(pollA);
  // sib-b's pipe restarts: until Desktop's first line reaches its program, it cannot call Desktop.
  const restartedB = pollLauncher(world.inputs, sibB, []);
  await reportOutcome(world.inputs, sibA, {
    id: toA.id,
    ok: false,
    reason: "Desktop MCP channel is unavailable",
    errorKind: "transport",
  });
  const toTarget = await expectCommand(targetPoll);
  expect(toTarget.kind).toBe("pipeSetModel");
  await reportOutcome(world.inputs, target, { id: toTarget.id, ok: true, via: "pipe" });
  expect(decodedValueOf(await switched)).toMatchObject({ via: "pipe", isPersistedInDesktop: false });
  world.inputs.onSeatEnded(sibB.seat, sibB.token);
  await firstB;
  expect(await restartedB).toEqual({ ok: true, value: { next: undefined } });
});

test("a Desktop call that went unanswered is named in the answer and flagged as one that may still land, switched or not", async () => {
  const target = makeSeat("target", "local_t");
  const sibling = makeSeat("sib-a", "local_a");
  const world = createWorld([target, sibling]);
  const unanswered = {
    ok: false,
    reason:
      "Desktop did not answer ccd_session_mgmt.set_session_model within 15000 ms; it may still switch the model",
    errorKind: "uncertain",
  } as const;
  const said =
    "Desktop was also asked through sib-a and did not answer in time; if that call still lands, Desktop switches to claude-opus-4-6 and keeps it.";

  const siblingPoll = pollLauncher(world.inputs, sibling, ["desktop-set-model"]);
  const targetPoll = pollLauncher(world.inputs, target, ["pipe-set-model"]);
  const switchedCall = world.callControl({ seat: target.seat, action: { kind: "setModel", model: MODEL } });
  const toSibling = await expectCommand(siblingPoll);
  await reportOutcome(world.inputs, sibling, { ...unanswered, id: toSibling.id });
  const toTarget = await expectCommand(targetPoll);
  await reportOutcome(world.inputs, target, {
    id: toTarget.id,
    ok: true,
    via: "pipe",
    note: "Switched in seatd-pipe only.",
  });
  expect(decodedValueOf(await switchedCall)).toMatchObject({
    via: "pipe",
    isPersistedInDesktop: false,
    note: `Switched in seatd-pipe only. ${said}`,
    canStillLand: true,
  });

  const siblingPollAgain = pollLauncher(world.inputs, sibling, ["desktop-set-model"]);
  const targetPollAgain = pollLauncher(world.inputs, target, ["pipe-set-model"]);
  const refusedCall = world.callControl({
    seat: target.seat,
    action: { kind: "setModel", model: MODEL },
    shouldReportUncertain: true,
  });
  const again = await expectCommand(siblingPollAgain);
  await reportOutcome(world.inputs, sibling, { ...unanswered, id: again.id });
  const toTargetAgain = await expectCommand(targetPollAgain);
  const busy =
    "the open turn did not end within 15000 ms, so set_model was not sent and the model is unchanged";
  await reportOutcome(world.inputs, target, {
    id: toTargetAgain.id,
    ok: false,
    reason: busy,
    errorKind: "refused",
  });
  // The pipe refused, but Desktop may still switch: the caller is told uncertain, not refused.
  expect(decodedValueOf(await refusedCall)).toEqual({
    seat: target.seat,
    kind: "setModel",
    status: "uncertain",
    reason: `${busy} ${said}`,
  });
});

interface Launchers {
  readonly seen: { toTarget: PipeControlCommandOut | undefined; pipeAskedAt: number; isEnded: boolean };
  readonly desktopAsked: string[];
}

/** Each launcher asks again as soon as an ask is answered, as a live one does, and the test sees what it was handed. */
function keepAsking(
  world: ReturnType<typeof createWorld>,
  launchers: Launchers,
  launcher: {
    readonly seat: ReturnType<typeof makeSeat>;
    readonly capabilities: readonly PipeControlCapability[];
  },
): void {
  pollLauncher(world.inputs, launcher.seat, launcher.capabilities)
    .then((taken) => {
      let command: PipeControlCommandOut | undefined;
      if (taken.ok) {
        command = taken.value.control;
      }
      if (command?.kind === "pipeSetModel") {
        launchers.seen.toTarget = command;
        launchers.seen.pipeAskedAt = world.clock.now();
        return;
      }
      if (command !== undefined) {
        launchers.desktopAsked.push(launcher.seat.seat);
      }
      if (!launchers.seen.isEnded) {
        keepAsking(world, launchers, launcher);
      }
    })
    .catch((error: unknown) => {
      throw error;
    });
}

/** Lets each Desktop call run out its window, one after another, until the target's own pipe is asked. */
async function runOutDesktopCalls(
  world: ReturnType<typeof createWorld>,
  launchers: Launchers,
  left: number,
): Promise<void> {
  if (launchers.seen.toTarget !== undefined || left === 0) {
    return;
  }
  await flush();
  world.clock.advance(DESKTOP_WINDOW_MS - 1);
  await flush();
  world.clock.advance(1);
  await flush();
  await runOutDesktopCalls(world, launchers, left - 1);
}

test("a switch tried through many siblings is answered before the client stops waiting for it", async () => {
  const target = makeSeat("target", "local_t");
  const siblings = Array.from({ length: MANY_SIBLINGS }, (_, index) =>
    makeSeat(`sib-${index}`, `local_${index}`),
  );
  const world = createWorld([target, ...siblings]);
  const launchers: Launchers = {
    seen: { toTarget: undefined, pipeAskedAt: 0, isEnded: false },
    desktopAsked: [],
  };
  keepAsking(world, launchers, { seat: target, capabilities: ["pipe-set-model"] });
  for (const sibling of siblings) {
    keepAsking(world, launchers, { seat: sibling, capabilities: ["desktop-set-model"] });
  }
  await flush();
  const startedAt = world.clock.now();
  const switched = world.callControl({ seat: target.seat, action: { kind: "setModel", model: MODEL } });
  await runOutDesktopCalls(world, launchers, MANY_SIBLINGS + 1);
  const { toTarget, pipeAskedAt } = launchers.seen;
  if (toTarget === undefined) {
    throw new Error("the switch never fell back to the target's own pipe");
  }
  await reportOutcome(world.inputs, target, { id: toTarget.id, ok: true, via: "pipe" });
  expect(decodedValueOf(await switched)).toMatchObject({ via: "pipe" });
  expect(launchers.desktopAsked.length).toBeGreaterThan(0);
  expect(pipeAskedAt - startedAt + PIPE_SWITCH_WORST_MS).toBeLessThan(AUTHENTICATED_IDLE_TIMEOUT_MS);
  launchers.seen.isEnded = true;
  for (const seat of [target, ...siblings]) {
    world.inputs.onSeatEnded(seat.seat, seat.token);
  }
  await flush();
});
