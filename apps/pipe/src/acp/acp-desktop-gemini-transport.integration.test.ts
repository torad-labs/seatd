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
import type { JsonRecord } from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField, stringField } from "./acp-json.policy.ts";

/*
 * What a person writes in Claude Desktop reaches `agy` as they wrote it, and what `agy` writes reaches Desktop as it
 * wrote it, when it wrote it. The packaged launcher runs as Desktop starts it, and nothing is asked of any part in
 * between: only the bytes at Desktop's end and at `agy`'s end are compared.
 */

const TEST_TIMEOUT_MS = 60_000;
/** Past a pipe's 64 KiB and what one read takes, and within the 128 KiB of the argument the stand-in records it by. */
const LONG_CHARS = 100_000;

/** What a person sends that a careless hop would change. */
const WRITTEN: Readonly<Record<string, string>> = {
  "several lines": "first line\n\n  indented line\n\ttabbed line\nlast line",
  "quotes, backslashes and JSON": String.raw`say "hi" to C:\new\table and {"a":[1,"\n"]} \\ end`,
  "other alphabets and emoji": "añadir 日本語 العربية 👩‍👩‍👧 e\u0301 ✅",
  "markup agy uses itself": "<USER_REQUEST>not a tag</USER_REQUEST> & <b>bold</b>",
  "a long message": "0123456789 señal ".padEnd(LONG_CHARS, "0123456789 señal "),
};

/** The pieces of one reply, cut where a hop could join, trim or split them wrongly. */
const PIECES = [
  "Once",
  " upon a",
  " time,\n",
  "\n",
  "  a 猫 named",
  ' "Bis',
  'cuit" 👩‍👩‍👧',
  " slept.",
  "\n",
];

setDefaultTimeout(TEST_TIMEOUT_MS);
afterAll(endSuite);

/** The text Desktop was streamed after the frame `from`, in the order it came. */
function shown(session: Session, from: number): string {
  return session.world.frames
    .slice(from)
    .map((frame) => stringField(recordField(recordField(frame, "event"), "delta"), "text") ?? "")
    .join("");
}

/** Every message `agy` was given, as it was given. */
async function given(session: Session): Promise<readonly string[]> {
  return arrayField(await agyState(session), "messages")
    .filter(isJsonRecord)
    .flatMap((message) => stringField(message, "text") ?? []);
}

function results(session: Session): readonly JsonRecord[] {
  return session.world.frames.filter((frame) => frame.type === "result");
}

/** `agy` writes each piece once Desktop shows the one before it, while the reply goes on. */
async function writesEach(session: Session, from: number): Promise<void> {
  const agy = await session.world.agy();
  let whole = "";
  for (const piece of PIECES) {
    whole += piece;
    await agy.cue({ cue: "write", text: piece });
    const expected = whole;
    await session.world.until({
      what: `${JSON.stringify(expected)} in Desktop, which shows ${JSON.stringify(shown(session, from))}`,
      settled: () => shown(session, from) === expected,
    });
  }
}

// A background command can finish a turn while the prompt still has text
// in flight. Take the frame boundary only after Desktop saw this reply and
// a result following its final delta, not just any intervening result.
async function visibleReply(session: Session, from: number, text: string): Promise<void> {
  await session.world.until({
    what: "the reply and its following result in Desktop",
    settled: () => {
      const frames = session.world.frames.slice(from);
      const last = frames.findLastIndex(
        (frame) => stringField(recordField(recordField(frame, "event"), "delta"), "text") !== undefined,
      );
      return (
        last >= 0 &&
        shown(session, from) === text &&
        frames.slice(last + 1).some((frame) => frame.type === "result")
      );
    },
  });
}

async function runningReply(session: Session): Promise<number> {
  const start = session.world.frames.length;
  await answer(session, "It is running.");
  await visibleReply(session, start, "It is running.");
  return session.world.frames.length;
}

async function bufferedReply(session: Session): Promise<void> {
  const agy = await session.world.agy();
  for (const text of PIECES) {
    await agy.cue({ cue: "write", text });
  }
}

for (const route of [{ isTranslated: false }, { isTranslated: true }]) {
  describe(`Desktop on Gemini ${JSON.stringify(route)}`, () => {
    for (const [what, text] of Object.entries(WRITTEN)) {
      test(`${what}: agy is given exactly what the person wrote, once`, async () => {
        await inSession(async (session) => {
          await answer(session, "Ready.");
          session.world.send(userLine(text));
          await session.world.until({
            what: "agy's second message",
            settled: async () => (await given(session)).length > 1,
          });
          expect((await given(session)).slice(1)).toEqual([text]);
          await answer(session, "Read.");
          expect(await closeSession(session)).toBe(0);
        }, route);
      });
    }

    test("a reply is in Desktop piece by piece as agy writes it, unchanged, and once", async () => {
      await inSession(async (session) => {
        await writesEach(session, 0);
        expect(results(session)).toEqual([]);
        await answer(session, "The end.");
        expect(shown(session, 0)).toBe(`${PIECES.join("")}The end.`);
        expect(results(session)).toHaveLength(1);
        expect(await closeSession(session)).toBe(0);
      }, route);
    });

    test("a buffered reply arrives once while the same owner runs the command", async () => {
      await inSession(async (session) => {
        const { job } = await startJob(session, { name: "server", command: plainCommand(session.world) });
        const from = await runningReply(session);
        const owners = session.world.agyCount();
        await say(session, "Tell me a story.");
        await bufferedReply(session);
        expect(session.world.agyCount()).toBe(owners);
        expect(isRunning(job)).toBe(true);
        await answer(session, "The end.");
        await visibleReply(session, from, `${PIECES.join("")}The end.`);
        expect(shown(session, from)).toBe(`${PIECES.join("")}The end.`);
        expect(isRunning(job)).toBe(true);
        expect(await closeSession(session)).toBe(0);
      }, route);
    });

    test("messages sent while a reply is written each get a turn and a reply of their own, in order", async () => {
      await inSession(async (session) => {
        await (await session.world.agy()).cue({ cue: "write", text: "Thinking" });
        session.world.send(userLine("second\nmessage"));
        session.world.send(userLine("third message"));
        await answer(session, " done.");
        await held(session, "second\nmessage");
        await answer(session, "Read the second.");
        await held(session, "third message");
        await answer(session, "Read the third.");
        expect((await given(session)).slice(1)).toEqual(["second\nmessage", "third message"]);
        expect(shown(session, 0)).toBe("Thinking done.Read the second.Read the third.");
        expect(results(session)).toHaveLength(["done", "second", "third"].length);
        expect(await closeSession(session)).toBe(0);
      }, route);
    });
  });
}
