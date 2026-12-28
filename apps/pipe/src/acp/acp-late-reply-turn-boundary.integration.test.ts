import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { endSuite } from "./_acp-job-probe.adapter.ts";
import { isRunning, startJob } from "./_acp-stop-commands.ts";
import { plainCommand } from "./_acp-stop-jobs.ts";
import {
  agyState,
  answer,
  closeSession,
  held,
  inSession,
  type Session,
  say,
  userLine,
} from "./_acp-stop-scene.ts";
import { recordField, stringField } from "./acp-json.policy.ts";

/*
 * A late driver or transcript copy of Turn 1's reply belongs to Turn 1's row alone: it must not be dropped from Turn 1,
 * and it must never appear in Turn 2 even when Turn 1's Stop hook or full-transcript flush arrives after Turn 2 opens,
 * or when Turn 2's own reply shares a prefix with Turn 1's reply.
 */

const TEST_TIMEOUT_MS = 60_000;

setDefaultTimeout(TEST_TIMEOUT_MS);
afterAll(endSuite);

function shownRange(session: Session, range: { readonly from: number; readonly to?: number }): string {
  return session.world.frames
    .slice(range.from, range.to)
    .map((frame) => stringField(recordField(recordField(frame, "event"), "delta"), "text") ?? "")
    .join("");
}

async function visibleReply(session: Session, from: number, text: string): Promise<void> {
  await session.world.until({
    what: `reply ${JSON.stringify(text)} and its result in Desktop`,
    settled: () => {
      const frames = session.world.frames.slice(from);
      const last = frames.findLastIndex(
        (frame) => stringField(recordField(recordField(frame, "event"), "delta"), "text") !== undefined,
      );
      return (
        last >= 0 &&
        shownRange(session, { from }) === text &&
        frames.slice(last + 1).some((frame) => frame.type === "result")
      );
    },
  });
}

for (const route of [{ isTranslated: false }, { isTranslated: true }]) {
  describe(`Turn-boundary late reply isolation ${JSON.stringify(route)}`, () => {
    test("turn-1 endTurn before turn 2 and late full flush preserve prefix-sharing turn 2", async () => {
      await inSession(async (session) => {
        const { job } = await startJob(session, { name: "server", command: plainCommand(session.world) });
        const turnOneFrom = session.world.frames.length;
        const agy = await session.world.agy();
        await agy.cue({ cue: "say", text: "It is running.", shouldHoldFull: true });
        await visibleReply(session, turnOneFrom, "It is running.");
        await agy.cue({ cue: "endTurn" });
        await session.world.until({
          what: "turn 1 prompt closed in agy",
          settled: async () => JSON.stringify(await agyState(session)).includes('"isOpen":false'),
        });
        const turnTwoFrom = session.world.frames.length;
        await say(session, "Tell me a story.");
        await agy.cue({ cue: "flushFull" });
        await answer(session, "It is running. All good.");
        await visibleReply(session, turnTwoFrom, "It is running. All good.");
        expect(shownRange(session, { from: turnOneFrom, to: turnTwoFrom })).toBe("It is running.");
        expect(shownRange(session, { from: turnTwoFrom })).toBe("It is running. All good.");
        expect(isRunning(job)).toBe(true);
        expect(await closeSession(session)).toBe(0);
      }, route);
    });

    test("co-flushed held steps and delayed Stop hook preserve short-prefix turn 2", async () => {
      await inSession(async (session) => {
        const { job } = await startJob(session, { name: "server", command: plainCommand(session.world) });
        const turnOneFrom = session.world.frames.length;
        const agy = await session.world.agy();
        await agy.cue({ cue: "say", text: "It is running.", shouldHoldFull: true });
        await visibleReply(session, turnOneFrom, "It is running.");
        const turnTwoFrom = session.world.frames.length;
        session.world.send(userLine("Tell me a story."));
        await agy.cue({ cue: "endTurn" });
        await held(session, "Tell me a story.");
        await agy.cue({ cue: "say", text: "It is", shouldHoldFull: true });
        await visibleReply(session, turnTwoFrom, "It is");
        await agy.cue({ cue: "flushFull" });
        await agy.cue({ cue: "endTurn" });
        expect(shownRange(session, { from: turnOneFrom, to: turnTwoFrom })).toBe("It is running.");
        expect(shownRange(session, { from: turnTwoFrom })).toBe("It is");
        expect(isRunning(job)).toBe(true);
        expect(await closeSession(session)).toBe(0);
        expect(shownRange(session, { from: turnTwoFrom })).toBe("It is");
      }, route);
    });
  });
}
