import { expect, test } from "bun:test";
import { type ManualPipeTimer, manualPipeTimer } from "../pipe/_manual-pipe-timer.ts";
import { runAgyDesktop } from "../stream-v2/pipe-agy-desktop.service.ts";
import { loseAgy, NEON, refusedWith } from "./_acp-adopt-helpers.ts";
import { askedOf, scriptedAgy, startingInTurn, userLine } from "./_acp-config-scene.ts";
import {
  controlLine,
  createLineStream,
  createSessionHarness,
  findControlReply,
  type LineStream,
  type SessionHarness,
} from "./_acp-fake.ts";
import { createFakeAgy, ROSTER_RESULT, updateOf } from "./_acp-fake-connection.ts";
import { createFakeWakeupWatch } from "./_acp-fake-stores.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AgentAnswer, JsonRecord } from "./acp.types.ts";

/*
 * Desktop asks for an effort as `agy` is lost in the middle of a turn, the `agy` started for it refuses the effort, and
 * Desktop closes the session while the translator is still taking that `agy` in (a slow read of its transcript). The
 * person is told what `agy` said, not only that the session closed: the translator already held the refusal when the
 * session closed (issue #455). Close stops waiting for the change after its reply grace, or the read ends first and
 * the change answers itself; either way the reason is the one `agy` gave.
 */

const NO_LOW = 'Thinking level "low" is not offered for model "Gemini 4 Neon"';
const EFFORT_LOW = { subtype: "apply_flag_settings", settings: { effortLevel: "low" } };
/** Long enough for the session to reach the held read of agy's transcript. */
const SETTLE_MS = 50;
/** One step of the session's clock: the grace the close gives a reply still owed (`IMMEDIATE_REPLY_GRACE_MS`). */
const GRACE_MS = 1000;

interface Scene {
  readonly harness: SessionHarness;
  readonly stdin: LineStream;
  readonly clock: ManualPipeTimer;
  readonly running: Promise<void>;
  release(): void;
}

/** Runs the scene up to the held transcript read of the `agy` that was started for `low` and refused it. */
async function refusedWhileTakenIn(): Promise<Scene> {
  const turn = Promise.withResolvers<AgentAnswer>();
  const first = createFakeAgy((method, _params, self): AgentAnswer | Promise<AgentAnswer> => {
    if (method === "prompt") {
      self.emit(
        updateOf({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "On it." } }),
      );
      return turn.promise;
    }
    return { kind: "result", result: ROSTER_RESULT };
  });
  const watch = createFakeWakeupWatch();
  let release = (): void => undefined;
  const refusing = scriptedAgy({
    refuseEffort: (): string => {
      release = watch.holdLooks();
      return NO_LOW;
    },
  });
  const harness = createSessionHarness({ argv: [`--model=${NEON}`], agy: first, wakeupWatch: watch.port });
  const stdin = createLineStream();
  const clock = manualPipeTimer();
  const deps = { ...startingInTurn(harness, [first, refusing]), turnTimer: clock };
  const running = runAgyDesktop(deps, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  stdin.push(userLine("u-1"));
  await waitUntil(() => first.calls.some((call) => call.method === "prompt"), "the turn");
  await loseAgy(harness, first);
  stdin.push(controlLine("effort-1", EFFORT_LOW));
  await Bun.sleep(SETTLE_MS);
  turn.resolve({ kind: "ended" });
  await waitUntil(() => askedOf(refusing, "effort").includes("low"), "agy asked for low");
  await Bun.sleep(SETTLE_MS);
  return { harness, stdin, clock, running, release };
}

const REFUSED_LOW = refusedWith(NO_LOW);

test("an effort refused by the agy started for it, closed while that agy is taken in, is answered with what agy said", async () => {
  const { harness, stdin, clock, running, release } = await refusedWhileTakenIn();
  const isAnsweredBeforeClose = findControlReply(harness.emitted, "effort-1") !== undefined;
  stdin.end();
  await waitUntil((): boolean => {
    clock.advance(GRACE_MS);
    return findControlReply(harness.emitted, "effort-1") !== undefined;
  });
  release();
  await running;

  expect(isAnsweredBeforeClose).toBe(false);
  expect(findControlReply(harness.emitted, "effort-1")).toMatchObject(REFUSED_LOW);
});

test("the same effort, whose read ends after the close stopped waiting for it, answers with what agy said", async () => {
  const { harness, stdin, clock, running, release } = await refusedWhileTakenIn();
  const isAnsweredBeforeClose = findControlReply(harness.emitted, "effort-1") !== undefined;
  stdin.end();
  await Bun.sleep(SETTLE_MS);
  clock.advance(GRACE_MS);
  await Bun.sleep(SETTLE_MS);
  release();
  await waitUntil((): boolean => findControlReply(harness.emitted, "effort-1") !== undefined);
  await running;

  expect(isAnsweredBeforeClose).toBe(false);
  expect(findControlReply(harness.emitted, "effort-1")).toMatchObject(REFUSED_LOW);
});

/*
 * Desktop sends the same effort line again under its id while the first is still being taken in, and closes the
 * session. The first is answered with agy's refusal. The second was asked of no `agy` yet: Close tells Desktop it was
 * cut short, since nothing tried it and failed, so the first one's refusal is not its reason.
 */

function repliesTo(emitted: readonly JsonRecord[], requestId: string): readonly JsonRecord[] {
  return emitted.filter(
    (line: JsonRecord): boolean =>
      line.type === "control_response" && findControlReply([line], requestId) !== undefined,
  );
}

test("an effort line sent again under its id, still unanswered at the close, is not given the first one's refusal", async () => {
  const { harness, stdin, clock, running, release } = await refusedWhileTakenIn();
  stdin.push(controlLine("effort-1", EFFORT_LOW));
  await Bun.sleep(SETTLE_MS);
  stdin.end();
  await waitUntil((): boolean => {
    clock.advance(GRACE_MS);
    return repliesTo(harness.emitted, "effort-1").length === 2;
  });
  release();
  await running;

  expect(repliesTo(harness.emitted, "effort-1")).toMatchObject([
    REFUSED_LOW,
    { response: { subtype: "error", error: expect.stringContaining("session closed before") } },
  ]);
});
