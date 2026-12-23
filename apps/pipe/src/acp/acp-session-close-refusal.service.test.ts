import { expect, test } from "bun:test";
import { type ManualPipeTimer, manualPipeTimer } from "../pipe/_manual-pipe-timer.ts";
import { runAgyDesktop } from "../stream-v2/pipe-agy-desktop.service.ts";
import {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  type FakeAgy,
  findControlReply,
  ROSTER_RESULT,
  type SessionHarness,
} from "./_acp-fake.ts";
import { createFakeWakeupWatch } from "./_acp-fake-stores.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, AcpConnection, JsonRecord } from "./acp.types.ts";

/*
 * Desktop asks for an effort, the `agy` asked for it ends before it answers, the `agy` started in its place refuses
 * the effort, and Desktop closes the session while the translator is still taking that `agy` in (a slow read of its
 * transcript). The person is told what `agy` said, not only that the session closed: the translator already held the
 * refusal when the session closed (issue #455). Close stops waiting for the change after its reply grace, or the read
 * ends first and the change answers itself; either way the reason is the one `agy` gave.
 */

const REFUSED_CODE = -32_602;
const NEON = "claude-antigravity--gem-4-neon";
const NO_LOW = 'Thinking level "low" is not offered for model "Gemini 4 Neon"';
const EFFORT_LOW = { subtype: "apply_flag_settings", settings: { effortLevel: "low" } };
/** Long enough for the session to reach the held read of agy's transcript. */
const SETTLE_MS = 50;
/** One step of the session's clock: the grace the close gives a reply still owed (`IMMEDIATE_REPLY_GRACE_MS`). */
const GRACE_MS = 1000;

function isAskedLow(method: string, params: JsonRecord): boolean {
  return method === "session/set_config_option" && params.value === "low";
}

const ENDED: AcpAnswer = { kind: "ended" };
const REFUSED_ANSWER: AcpAnswer = { kind: "refused", code: REFUSED_CODE, message: NO_LOW };
const OPENED: AcpAnswer = { kind: "result", result: ROSTER_RESULT };
const DONE: AcpAnswer = { kind: "result", result: {} };

/** An `agy` that opens on the roster; asked for `low`, it does what `onLow` says. */
function rosterAgy(onLow: (self: FakeAgy) => AcpAnswer | Promise<AcpAnswer>): FakeAgy {
  return createFakeAgy(
    (method: string, params: JsonRecord, self: FakeAgy): AcpAnswer | Promise<AcpAnswer> => {
      if (isAskedLow(method, params)) {
        return onLow(self);
      }
      if (method === "session/new" || method === "session/resume") {
        return OPENED;
      }
      return DONE;
    },
  );
}

/** An `agy` that ends while it is asked for `low`, and one started after it that refuses `low`. */
function endingThenRefusing(): readonly [FakeAgy, FakeAgy] {
  const ending = rosterAgy((self: FakeAgy): AcpAnswer => {
    self.closeIncoming();
    return ENDED;
  });
  const refusing = rosterAgy((): AcpAnswer => REFUSED_ANSWER);
  return [ending, refusing];
}

/** The session's deps starting the `agy`s given in order, on the clock given. */
function startingInTurn(
  harness: SessionHarness,
  starts: readonly [FakeAgy, FakeAgy],
  turnTimer: ManualPipeTimer,
): SessionHarness["deps"] {
  let spawns = 0;
  return {
    ...harness.deps,
    turnTimer,
    startAgy: (): Promise<{ readonly connection: AcpConnection; readonly reason: string }> => {
      const start = starts[Math.min(spawns, starts.length - 1)] ?? starts[0];
      spawns += 1;
      return Promise.resolve({ connection: start.connection, reason: "" });
    },
  };
}

interface Scene {
  readonly harness: SessionHarness;
  readonly clock: ManualPipeTimer;
  readonly running: Promise<void>;
  release(): void;
  /** Whether Desktop had its answer before its input closed. */
  readonly isAnsweredBeforeClose: boolean;
}

/** Runs the scene up to the moment Desktop's input closes, with the reopened `agy`'s transcript read held. */
async function refusedWhileTakenIn(): Promise<Scene> {
  const [ending, refusing] = endingThenRefusing();
  const watch = createFakeWakeupWatch();
  const harness = createSessionHarness({ argv: [`--model=${NEON}`], agy: ending, wakeupWatch: watch.port });
  const stdin = createLineStream();
  const clock = manualPipeTimer();
  const running = runAgyDesktop(startingInTurn(harness, [ending, refusing], clock), stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined);
  const release = watch.holdLooks();
  stdin.push(controlLine("effort-1", EFFORT_LOW));
  await waitUntil(() => refusing.calls.some((call) => isAskedLow(call.method, call.params)));
  await Bun.sleep(SETTLE_MS);
  const isAnsweredBeforeClose = findControlReply(harness.emitted, "effort-1") !== undefined;
  stdin.end();
  return { harness, clock, running, release, isAnsweredBeforeClose };
}

const CLOSED_UNANSWERED = "session closed before the request was answered";
const REFUSED_LOW = { response: { subtype: "error", error: expect.stringContaining(NO_LOW) } };

test("an effort refused by the agy started for it, closed while that agy is taken in, is answered with what agy said", async () => {
  const scene = await refusedWhileTakenIn();
  await waitUntil((): boolean => {
    scene.clock.advance(GRACE_MS);
    return findControlReply(scene.harness.emitted, "effort-1") !== undefined;
  });
  scene.release();
  await scene.running;

  expect(scene.isAnsweredBeforeClose).toBe(false);
  expect(findControlReply(scene.harness.emitted, "effort-1")).toMatchObject(REFUSED_LOW);
});

test("the same effort, whose read ends after the close stopped waiting for it, answers with what agy said", async () => {
  const scene = await refusedWhileTakenIn();
  await Bun.sleep(SETTLE_MS);
  scene.clock.advance(GRACE_MS);
  await Bun.sleep(SETTLE_MS);
  scene.release();
  await waitUntil((): boolean => findControlReply(scene.harness.emitted, "effort-1") !== undefined);
  await scene.running;

  expect(scene.isAnsweredBeforeClose).toBe(false);
  expect(findControlReply(scene.harness.emitted, "effort-1")).toMatchObject(REFUSED_LOW);
});

/*
 * Desktop sends the same effort line again under its id while the first is still being taken in. The first is
 * answered with agy's refusal; the second is asked of the `agy` now running, which has not answered when Desktop
 * closes the session. Close tells Desktop the second was cut short: nothing tried it and failed, so the first one's
 * refusal is not its reason.
 */

function repliesTo(emitted: readonly JsonRecord[], requestId: string): readonly JsonRecord[] {
  return emitted.filter(
    (line: JsonRecord): boolean =>
      line.type === "control_response" && findControlReply([line], requestId) !== undefined,
  );
}

test("an effort line sent again under its id, still unanswered at the close, is not given the first one's refusal", async () => {
  const [ending] = endingThenRefusing();
  let lows = 0;
  let answerSecond = (_answer: AcpAnswer): void => undefined;
  const refusing = rosterAgy((): AcpAnswer | Promise<AcpAnswer> => {
    lows += 1;
    if (lows === 1) {
      return REFUSED_ANSWER;
    }
    return new Promise((resolve: (answer: AcpAnswer) => void): void => {
      answerSecond = resolve;
    });
  });
  const watch = createFakeWakeupWatch();
  const harness = createSessionHarness({ argv: [`--model=${NEON}`], agy: ending, wakeupWatch: watch.port });
  const stdin = createLineStream();
  const clock = manualPipeTimer();
  const running = runAgyDesktop(startingInTurn(harness, [ending, refusing], clock), stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined);
  const release = watch.holdLooks();
  stdin.push(controlLine("effort-1", EFFORT_LOW));
  await waitUntil(() => lows === 1);
  stdin.push(controlLine("effort-1", EFFORT_LOW));
  await Bun.sleep(SETTLE_MS);
  release();
  await waitUntil(() => lows === 2);
  stdin.end();
  await waitUntil((): boolean => {
    clock.advance(GRACE_MS);
    return repliesTo(harness.emitted, "effort-1").length === 2;
  });
  answerSecond(REFUSED_ANSWER);
  await running;

  expect(repliesTo(harness.emitted, "effort-1")).toMatchObject([
    REFUSED_LOW,
    { response: { subtype: "error", error: CLOSED_UNANSWERED } },
  ]);
});
