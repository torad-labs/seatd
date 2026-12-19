import type { SeatdClient } from "@seatd/client/seatd-client";
import { afterEach, describe, expect, test } from "@seatd/host/_seated-tests";
import type { DeliveryStatusResult } from "@seatd/protocol/verb-results-messaging";
import type { SubmitResult } from "@seatd/protocol/verb-results-seat-input";
import { DRAFT_WAIT_WINDOW_MS, UNSTYLED_INPUT_BOX } from "#features/messaging/delivery.policy.ts";
import { createCleanups } from "./_cleanups.ts";
import { type BootedDaemon, bootDaemon, drive, makeHome, unwrap } from "./_harness.ts";
import { ENTER, type LineSeat, lineSeatLauncher, pasteOf } from "./_line-seat.ts";

/**
 * One writer at a time per seat, through the daemon graph the daemon runs (kernel/seat-input-gate.ts): the
 * messaging pump's paste, the submit verb's closed loop and the write verb's keys take turns at a seat's input,
 * and never wait for another seat's. Only the PTY is a fake: each seat edits one input line the way a harness's
 * input box does, keeps every write it received, and can hold back its echo so a closed loop stays open for as
 * long as the test wants.
 */

/** States a delivery leaves `actuating` for once its closed loop has answered. */
const PAST_ACTUATING: readonly string[] = ["actuated", "confirmed", "unverifiable", "failed"];
/** How many looks a wait takes with the clock still, how far a slice moves the clock, and the budgets in ms. */
const STILL_CLOCK_LOOKS = 2000;
const CLOCK_SLICE_MS = 20;
const DELIVERY_BUDGET_MS = 10_000;
const ANSWER_LIMIT_MS = 1000;
const WRITER_TURN_TIMEOUT_MS = 60_000;
/** Keys that put no text on a seat's input line, as an operator's Esc does not. */
const ESCAPE = "\u001b";
/** Words an operator was in the middle of writing in a seat's input. */
const DRAFT = "half a thought, still being written";

const cleanups = createCleanups();

afterEach(cleanups.runAll);

interface LineSeatDaemon {
  readonly daemon: BootedDaemon;
  seat(name: string): LineSeat;
}

/** Boots a daemon over line seats and spawns each named seat. */
async function bootWithSeats(names: readonly string[]): Promise<LineSeatDaemon> {
  const home = await makeHome();
  cleanups.add(home.remove);
  const seats = new Map<string, LineSeat>();
  const daemon = await bootDaemon(home, { launcher: lineSeatLauncher(seats) });
  cleanups.add(async () => {
    await daemon.stop();
  });
  for (const name of names) {
    unwrap(await daemon.host.spawn({ seat: name, provider: "claude" }));
  }
  return {
    daemon,
    seat: (name: string): LineSeat => {
      const found = seats.get(name);
      if (found === undefined) {
        throw new Error(`seat ${name} was never started`);
      }
      return found;
    },
  };
}

/** Yields to real I/O with the manual clock standing still, until the probe holds. Every timer stays parked. */
async function untilWithClockStill(probe: () => boolean, what: string): Promise<void> {
  for (let turn = 0; turn < STILL_CLOCK_LOOKS; turn += 1) {
    if (probe()) {
      return;
    }
    await Bun.sleep(1);
  }
  throw new Error(`never saw ${what}`);
}

/**
 * Advances the manual clock a slice at a time until the probe holds, and no further than `budgetMs`: a closed
 * loop parked on a held echo gives up 2 s after its paste, so the budget keeps it open.
 */
async function advanceUntil(
  daemon: BootedDaemon,
  options: { readonly budgetMs: number; readonly what: string },
  probe: () => Promise<boolean>,
): Promise<void> {
  const startMs = daemon.root.clock.now();
  while (daemon.root.clock.now() - startMs < options.budgetMs) {
    if (await probe()) {
      return;
    }
    daemon.root.clock.advance(CLOCK_SLICE_MS);
    await Bun.sleep(1);
  }
  throw new Error(`never saw ${options.what} within ${options.budgetMs} ms of the clock`);
}

/**
 * One look of the pump at the outbox and a slice more: it looks once a second (the daemon root's pump timer,
 * 15-fleet-commands.md §4.2), so a cycle has taken up a message queued before the clock moved this far. It
 * stays under the 2 s a closed loop waits for a held echo.
 */
const PUMP_LOOK_MS = 1100;

/** Advances the manual clock by `ms`, a slice at a time, yielding to real I/O between the slices. */
async function advanceBy(daemon: BootedDaemon, ms: number): Promise<void> {
  for (let moved = 0; moved < ms; moved += CLOCK_SLICE_MS) {
    daemon.root.clock.advance(CLOCK_SLICE_MS);
    await Bun.sleep(1);
  }
}

/** Answers with the call's value, or undefined if it has not answered after a second of real time. */
function answeredSoon<T>(pending: Promise<T>): Promise<T | undefined> {
  return Promise.race([pending, Bun.sleep(ANSWER_LIMIT_MS).then(() => undefined)]);
}

/** The row's state, asked on a connection with no verb in flight: a connection runs one verb at a time. */
async function deliveryState(client: SeatdClient, messageId: string): Promise<DeliveryStatusResult> {
  return unwrap(await client.deliveryStatus(messageId));
}

/** Drives the clock until the delivery's closed loop has answered and the row has left `actuating`. */
async function untilPastActuating(
  daemon: BootedDaemon,
  options: { readonly client: SeatdClient; readonly messageId: string; readonly budgetMs?: number },
): Promise<DeliveryStatusResult> {
  const { client, messageId } = options;
  await advanceUntil(
    daemon,
    { budgetMs: options.budgetMs ?? DELIVERY_BUDGET_MS, what: "the delivery past actuating" },
    async () => {
      const { state } = await deliveryState(client, messageId);
      return PAST_ACTUATING.includes(state);
    },
  );
  return deliveryState(client, messageId);
}

/** builder-b's keys and a whole closed loop. Throws if the submit waits on builder-a's loop. */
async function submitToSecondSeatWhileClockStill(daemon: BootedDaemon): Promise<SubmitResult> {
  unwrap(await daemon.host.write({ seat: "builder-b", bytes: ESCAPE }));
  const answer = await answeredSoon(daemon.host.submit({ seat: "builder-b", text: "b note" }));
  if (answer === undefined) {
    throw new Error("builder-b's submit waited");
  }
  return unwrap(answer);
}

describe("one writer at a time per seat: the pump's loop", () => {
  test(
    "keys and a submit sent while the pump pastes land after its loop, and another seat goes on meanwhile",
    async () => {
      const { daemon, seat } = await bootWithSeats(["builder-a", "builder-b"]);
      const builderA = seat("builder-a");
      const builderB = seat("builder-b");

      // The pump pastes into builder-a's empty line, then waits for an echo the seat holds back.
      builderA.holdEcho();
      const queued = unwrap(await daemon.host.sendMessage({ seat: "builder-a", text: "pump note" }));
      await advanceUntil(daemon, { budgetMs: 1500, what: "the pump's paste" }, () =>
        Promise.resolve(builderA.typed.length > 0),
      );
      expect(builderA.typed).toEqual([pasteOf("host: pump note")]);

      // Mid-loop, an operator's keys are answered at once, and another connection's submit is sent. Neither
      // types into builder-a while the pump's loop is open.
      expect(unwrap(await daemon.host.write({ seat: "builder-a", bytes: ESCAPE }))).toEqual({});
      const operator = await daemon.connect(daemon.hostToken);
      const operatorSubmit = operator.submit({ seat: "builder-a", text: "operator note" });

      // builder-b does not wait for builder-a's loop: its keys and a whole closed loop go through with the
      // clock standing still, which keeps builder-a's loop open.
      expect(await submitToSecondSeatWhileClockStill(daemon)).toMatchObject({
        isSubmitted: true,
        attempts: 1,
      });
      expect(builderB.typed).toEqual([ESCAPE, pasteOf("b note"), ENTER]);
      expect(builderA.typed).toEqual([pasteOf("host: pump note")]);

      // The echo shows. The pump's loop ends, then the keys land, then the operator's loop runs whole.
      builderA.releaseEcho();
      const receipt = unwrap(await drive(daemon.root, operatorSubmit));
      expect(receipt).toMatchObject({ isSubmitted: true, attempts: 1 });
      const delivered = await untilPastActuating(daemon, {
        client: daemon.host,
        messageId: queued.messageId,
      });
      expect(delivered.state).toBe("actuated");
      expect(builderA.typed).toEqual([
        pasteOf("host: pump note"),
        ENTER,
        ESCAPE,
        pasteOf("operator note"),
        ENTER,
      ]);
      operator.close();
    },
    WRITER_TURN_TIMEOUT_MS,
  );
});

describe("one writer at a time per seat: the submit verb's loop", () => {
  test(
    "the pump waits for a submit verb's loop on the seat, and keys sent meanwhile land after both",
    async () => {
      const { daemon, seat } = await bootWithSeats(["builder-a"]);
      const builderA = seat("builder-a");

      // The submit verb pastes into the empty line, then waits for an echo the seat holds back.
      builderA.holdEcho();
      const verbSubmit = daemon.host.submit({ seat: "builder-a", text: "verb note" });
      await untilWithClockStill(() => builderA.typed.length > 0, "the submit verb's paste");
      expect(builderA.typed).toEqual([pasteOf("verb note")]);

      // The pump takes the message up on its next look and stands at builder-a's input. A row is written only
      // inside its seat's turn, so while it waits the row is still queued, and nothing is typed.
      const operator = await daemon.connect(daemon.hostToken);
      const queued = unwrap(await operator.sendMessage({ seat: "builder-a", text: "pump note" }));
      await advanceBy(daemon, PUMP_LOOK_MS);
      expect((await deliveryState(operator, queued.messageId)).state).toBe("queued");
      expect(unwrap(await operator.write({ seat: "builder-a", bytes: ESCAPE }))).toEqual({});
      expect(builderA.typed).toEqual([pasteOf("verb note")]);

      // The echo shows. The verb's loop ends, the pump's runs whole, and the keys come last.
      builderA.releaseEcho();
      const receipt = unwrap(await drive(daemon.root, verbSubmit));
      expect(receipt).toMatchObject({ isSubmitted: true, attempts: 1 });
      const delivered = await untilPastActuating(daemon, { client: operator, messageId: queued.messageId });
      expect(delivered.state).toBe("actuated");
      await untilWithClockStill(() => builderA.typed.includes(ESCAPE), "the operator's keys");
      expect(builderA.typed).toEqual([
        pasteOf("verb note"),
        ENTER,
        pasteOf("host: pump note"),
        ENTER,
        ESCAPE,
      ]);
      operator.close();
    },
    WRITER_TURN_TIMEOUT_MS,
  );
});

/** Waits, with the clock still, until the seat's screen shows `text`. */
async function untilScreenShows(
  daemon: BootedDaemon,
  options: { readonly seat: string; readonly text: string },
): Promise<void> {
  for (let look = 0; look < STILL_CLOCK_LOOKS; look += 1) {
    const read = unwrap(await daemon.host.readScreen(options.seat));
    if ("frame" in read && read.frame.includes(options.text)) {
      return;
    }
    await Bun.sleep(1);
  }
  throw new Error(`the screen never showed ${options.text}`);
}

describe("a draft in a seat's input", () => {
  test(
    "a queued message waits on the draft and then fails, a submit verb finds it, neither types anything, the draft stays, and a resend goes through once it is sent",
    async () => {
      const { daemon, seat } = await bootWithSeats(["builder-a"]);
      const builderA = seat("builder-a");
      unwrap(await daemon.host.write({ seat: "builder-a", bytes: DRAFT }));
      await untilScreenShows(daemon, { seat: "builder-a", text: DRAFT });

      // The pump's row waits for the draft to go, then fails with its reason and its kind, and the seat was sent
      // no byte of it.
      const queued = unwrap(await daemon.host.sendMessage({ seat: "builder-a", text: "pump note" }));
      const failed = await untilPastActuating(daemon, {
        client: daemon.host,
        messageId: queued.messageId,
        budgetMs: DRAFT_WAIT_WINDOW_MS + DELIVERY_BUDGET_MS,
      });
      expect(failed).toMatchObject({
        state: "failed",
        failureReason: UNSTYLED_INPUT_BOX,
        failureKind: "draft-in-input",
        route: "terminal",
      });
      expect(failed.updatedAt - failed.enqueuedAt).toBeGreaterThanOrEqual(DRAFT_WAIT_WINDOW_MS);

      // The submit verb ends the same way, with nothing pressed.
      const receipt = unwrap(
        await drive(daemon.root, daemon.host.submit({ seat: "builder-a", text: "verb note" })),
      );
      expect(receipt).toMatchObject({ isSubmitted: false, attempts: 0 });

      // The seat was sent only the operator's own draft, and still shows it.
      expect(builderA.typed).toEqual([DRAFT]);
      await untilScreenShows(daemon, { seat: "builder-a", text: DRAFT });

      // The operator sends the draft, and the input is empty: the resend is typed whole.
      unwrap(await daemon.host.write({ seat: "builder-a", bytes: ENTER }));
      const resent = unwrap(await daemon.host.sendMessage({ seat: "builder-a", text: "pump note" }));
      const delivered = await untilPastActuating(daemon, {
        client: daemon.host,
        messageId: resent.messageId,
      });
      expect(delivered.state).toBe("actuated");
      expect(builderA.typed).toEqual([DRAFT, ENTER, pasteOf("host: pump note"), ENTER]);
    },
    WRITER_TURN_TIMEOUT_MS,
  );
});
