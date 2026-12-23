import { expect, test } from "bun:test";
import { manualPipeTimer } from "../pipe/_manual-pipe-timer.ts";
import {
  END_TURN,
  frames,
  type InteractionScene,
  interactionScene,
  readStep,
  results,
  send,
} from "./_acp-interaction-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, AcpSessionDeps, JsonRecord } from "./acp.types.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * What becomes of a turn whose session closes on `agy`'s answer. An answer with no usage may be a killed `agy`'s, and a
 * closed session no longer sees what would tell, so the turn is lost, and Desktop is told why. The answer of an agent
 * that never says it names usage stands.
 */

const A = "5eed0000-0000-4000-8000-0000000000a1";
const S = "5eed0000-0000-4000-8000-0000000000c3";
const INTERNAL_ERROR = -32_603;
/** Longer than a test may run: a wait for a shutdown ends when the test's clock says so. */
const UNREACHED_SETTLE_MS = 60_000;

/** The session closes on the answer to its turn's last prompt: before the bridge waits for a shutdown, or in the wait. */
async function closedOnAnswer(answer: {
  readonly to: readonly string[];
  readonly is: AcpAnswer;
  readonly isWaited: boolean;
  readonly hello?: JsonRecord;
}): Promise<InteractionScene> {
  const shutdown = Promise.withResolvers<void>();
  const clock = manualPipeTimer();
  const waits: number[] = [];
  const after = (milliseconds: number, fire: () => void): (() => void) => {
    waits.push(milliseconds);
    return clock.after(milliseconds, fire);
  };
  const scene = await interactionScene({
    ...(answer.hello !== undefined && { hello: answer.hello }),
    protocol: (deps: AcpSessionDeps, lines: AsyncIterable<string>): Promise<void> =>
      runAcpSession({ ...deps, readSettleMs: UNREACHED_SETTLE_MS, turnTimer: { ...clock, after } }, lines, {
        shutdown: shutdown.promise,
      }),
  });
  for (const [index, uuid] of answer.to.entries()) {
    send(scene, uuid);
    await waitUntil(() => scene.prompts.length > index, `${uuid} given`);
    if (index === 0) {
      scene.wakeup.emit(readStep(scene, 1));
    }
  }
  const release = scene.wakeup.holdLooks();
  const before = scene.looks();
  scene.prompts.at(-1)?.resolve(answer.is);
  await waitUntil(() => scene.looks() > before, "the turn's last look");
  if (answer.isWaited) {
    release();
    await waitUntil(() => waits.includes(UNREACHED_SETTLE_MS), "the wait for a shutdown");
  }
  shutdown.resolve();
  await scene.running;
  release();
  clock.advance(UNREACHED_SETTLE_MS);
  await waitUntil(() => results(scene).length > 0, "A's result");
  return scene;
}

/** Why the turn failed, as Desktop is told it. */
function failures(scene: InteractionScene): readonly (string | undefined)[] {
  const work = scene.seen.filter((seen) => seen.kind === "work").map((seen) => seen.fact);
  return work.filter((fact) => fact.kind === "used").map((fact) => fact.error);
}

for (const { when, isWaited } of [
  { when: "before the bridge waits for a shutdown", isWaited: false },
  { when: "while the bridge waits for a shutdown", isWaited: true },
]) {
  test(`a session that closes on a bare end_turn, ${when}, says so and shows no unread message`, async () => {
    const scene = await closedOnAnswer({ to: [A, S], is: END_TURN, isWaited });
    expect(failures(scene)).toEqual(["session closed before agy answered"]);
    expect(frames(scene).filter((line) => line.type === "user" && line.uuid === S)).toEqual([]);
  });
}

for (const isWaited of [false, true]) {
  test(`a session that closes on a bare end_turn keeps the turn of an agent that never says it names usage (waited: ${isWaited})`, async () => {
    const scene = await closedOnAnswer({ to: [A], is: END_TURN, isWaited, hello: {} });
    expect(failures(scene)).toEqual([undefined]);
  });
}

test("a prompt agy failed as the session closed is told as that failure", async () => {
  const failed: AcpAnswer = { kind: "refused", code: INTERNAL_ERROR, message: "Internal error" };
  const scene = await closedOnAnswer({ to: [A], is: failed, isWaited: false });
  expect(failures(scene)).toEqual(["agy refused: Internal error"]);
});
