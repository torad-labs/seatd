import { expect, test } from "bun:test";
import type { AdapterFact, Fields } from "@seatd/protocol/pipe-interfaces.types";
import {
  DESKTOP_FULL_CATALOG,
  factEvent,
  makeFact,
  parseFrames,
  requireAction,
} from "./_translator-test-fixtures.ts";
import { acpTranslator } from "./acp-translator.service.ts";
import { openTranslator } from "./pipe-translator.service.ts";

/* An ACP client's prompt gets one answer: from the turn that had it, or that no turn will. */

const RPC = 7;
const JOINED_RPC = 8;
const UNREAD_RPC = 9;

/** A client whose prompt the program has, and what each fact told since makes it hear. */
async function prompted(): Promise<{
  readonly input: string;
  prompt(id: number): Promise<string>;
  hears(...facts: readonly AdapterFact[]): Promise<readonly Fields[]>;
}> {
  const opened = await openTranslator(acpTranslator(), {
    source: "pipe:acp-answers",
    sessionId: "s",
    actor: "editor",
    generation: 1,
    catalog: DESKTOP_FULL_CATALOG,
  });
  if (!opened.ok) {
    throw new Error(opened.negotiation.reason);
  }
  const { session } = opened;
  const prompt = async (id: number): Promise<string> => {
    const params = { sessionId: "s", prompt: [{ type: "text", text: "work" }] };
    const { actions } = await session.onClient(
      JSON.stringify({ jsonrpc: "2.0", id, method: "session/prompt", params }),
    );
    return requireAction(actions).id;
  };
  let seq = 0;
  return {
    input: await prompt(RPC),
    prompt,
    hears: async (...facts: readonly AdapterFact[]): Promise<readonly Fields[]> => {
      const frames: Fields[] = [];
      for (const fact of facts) {
        seq += 1;
        frames.push(...parseFrames((await session.onStream(factEvent(fact, seq))).frames));
      }
      return frames;
    },
  };
}

function turn(id: string, opener: string, status: string, reply: string | null): readonly AdapterFact[] {
  const of = { turn: id, opener };
  return [
    makeFact(`o ${id}`, "turnOpened", { payload: of }),
    makeFact(`e ${id}`, "turnEnded", {
      payload: { ...of, contributors: [], unconfirmed: [], status, reply },
    }),
  ];
}

test("a prompt its turn gave back is answered by the turn that runs it", async () => {
  const { input, hears } = await prompted();
  expect(await hears(...turn("1:t1", input, "requeued", null))).toEqual([]);
  const frames = await hears(...turn("1:t2", input, "succeeded", "done"));
  expect(frames.map(({ method, id }) => method ?? id)).toEqual(["session/update", RPC]);
  expect(frames.at(-1)?.result).toEqual({ stopReason: "end_turn" });
});

const LEFT = [
  { status: "withdrawn", turn: undefined, answer: { result: { stopReason: "cancelled" } } },
  { status: "dropped", turn: undefined, answer: { error: { message: "no agy" } } },
  { status: "uncertain", turn: undefined, answer: { error: { message: "no agy" } } },
  // Another message's turn let go of it, and that turn's end will not name it.
  { status: "withdrawn", turn: "1:t1", answer: { result: { stopReason: "cancelled" } } },
] as const;

test("a prompt no turn took gets its terminal response exactly once", async () => {
  for (const { status, turn: id, answer } of LEFT) {
    const { input, hears } = await prompted();
    const opened = makeFact("o", "turnOpened", { payload: { turn: "1:t1", opener: "another's" } });
    const payload = { input, status, reason: "no agy", ...(id !== undefined && { turn: id }) };
    const left = makeFact("x", "input", { payload });
    const [frame, ...more] = await hears(opened, left, left);
    expect(frame, status).toMatchObject({ id: RPC, ...answer });
    expect(more, status).toEqual([]);
  }
});

const DONE = { result: { stopReason: "end_turn" } };
const STOPPED = { result: { stopReason: "cancelled" } };
const FAILED = { error: { message: "failed" } };
const UNKNOWN = { error: { message: "uncertain" } };
const ENDS = [
  { status: "succeeded", reply: "done", opener: "entered", had: DONE, unread: UNKNOWN },
  { status: "interrupted", reply: null, opener: "entered", had: STOPPED, unread: STOPPED },
  { status: "failed", reply: null, opener: "dropped", had: FAILED, unread: UNKNOWN },
] as const;

test("a turn's end answers its opener, each prompt that joined it and one it may not have read, once", async () => {
  for (const { status, reply, opener, had, unread } of ENDS) {
    const { input, prompt, hears } = await prompted();
    const steer = await prompt(JOINED_RPC);
    const lost = await prompt(UNREAD_RPC);
    const of = { turn: "1:t1", opener: input };
    const inTurn = (id: string, state: string): AdapterFact =>
      makeFact(`i ${id}`, "input", { payload: { input: id, status: state, turn: "1:t1" } });
    const ended = { ...of, contributors: [steer], unconfirmed: [lost], status, reply };
    const end = makeFact("e", "turnEnded", { payload: ended });
    const before = await hears(
      makeFact("o", "turnOpened", { payload: of }),
      inTurn(input, opener),
      inTurn(steer, "absorbed"),
      inTurn(lost, "uncertain"),
    );
    expect(before, status).toEqual([]);
    const answers = (await hears(end)).filter(({ id }) => id !== undefined);
    expect(answers, status).toMatchObject([
      { id: RPC, ...had },
      { id: JOINED_RPC, ...had },
      { id: UNREAD_RPC, ...unread },
    ]);
    expect((await hears(end)).filter(({ id }) => id !== undefined)).toEqual([]);
  }
});
