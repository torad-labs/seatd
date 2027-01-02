import { expect, test } from "bun:test";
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
import type { AcpSessionDeps, AgentAnswer } from "./acp.types.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * What becomes of a turn whose session closes as `agy` ends it, before the bridge has looked at what `agy` recorded
 * last. One `agy` finished stands, and one it failed keeps its failure. One `agy` was lost in is told as ended by the
 * session, and shows no message `agy` was not seen to read.
 */

const A = "5eed0000-0000-4000-8000-0000000000a1";
const S = "5eed0000-0000-4000-8000-0000000000c3";

/** The session closes on the end of the turn the messages `to` are in. */
async function closedOnAnswer(to: readonly string[], answer: AgentAnswer): Promise<InteractionScene> {
  const shutdown = Promise.withResolvers<void>();
  const scene = await interactionScene({
    protocol: (deps: AcpSessionDeps, lines: AsyncIterable<string>): Promise<void> =>
      runAcpSession(deps, lines, { shutdown: shutdown.promise }),
  });
  for (const [index, uuid] of to.entries()) {
    send(scene, uuid);
    await waitUntil(() => scene.prompts.length > index, `${uuid} given`);
    if (index === 0) {
      scene.wakeup.emit(readStep(scene, 1));
    }
  }
  const release = scene.wakeup.holdLooks();
  const before = scene.looks();
  scene.prompts.at(-1)?.resolve(answer);
  await waitUntil(() => scene.looks() > before, "the turn's last look");
  shutdown.resolve();
  await scene.running;
  release();
  await waitUntil(() => results(scene).length > 0, "A's result");
  return scene;
}

/** Why the turn failed, as Desktop is told it. */
function failures(scene: InteractionScene): readonly (string | undefined)[] {
  const work = scene.seen.filter((seen) => seen.kind === "work").map((seen) => seen.fact);
  return work.filter((fact) => fact.kind === "used").map((fact) => fact.error);
}

test("a session that closes as agy is lost says that it closed, and shows no unread message", async () => {
  const scene = await closedOnAnswer([A, S], { kind: "ended" });
  expect(failures(scene)).toEqual(["session closed before agy answered"]);
  expect(frames(scene).filter((line) => line.type === "user" && line.uuid === S)).toEqual([]);
});

test("a turn agy finished as the session closed is a finished turn", async () => {
  expect(failures(await closedOnAnswer([A], END_TURN))).toEqual([undefined]);
});

test("a turn agy failed as the session closed is told as that failure", async () => {
  const scene = await closedOnAnswer([A], { kind: "refused", message: "Internal error" });
  expect(failures(scene)).toEqual(["agy refused: Internal error"]);
});
