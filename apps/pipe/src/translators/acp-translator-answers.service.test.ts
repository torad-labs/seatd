import { expect, test } from "bun:test";
import type { AdapterFact, Fields } from "@seatd/protocol/pipe-interfaces.types";
import type { TranslatorAction } from "@seatd/protocol/pipe-translators.types";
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

interface Heard {
  readonly frames: readonly Fields[];
  readonly actions: readonly TranslatorAction[];
}

/** A client whose prompt the program has, and what each fact told since makes it hear and do. */
async function prompted(): Promise<{
  readonly input: string;
  prompt(id: number): Promise<string>;
  cancel(): Promise<readonly TranslatorAction[]>;
  tells(...facts: readonly AdapterFact[]): Promise<Heard>;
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
  const tells = async (...facts: readonly AdapterFact[]): Promise<Heard> => {
    const frames: Fields[] = [];
    const actions: TranslatorAction[] = [];
    for (const fact of facts) {
      seq += 1;
      const told = await session.onStream(factEvent(fact, seq));
      frames.push(...parseFrames(told.frames));
      actions.push(...told.actions);
    }
    return { frames, actions };
  };
  return {
    input: await prompt(RPC),
    prompt,
    cancel: async () => {
      const params = { sessionId: "s" };
      const line = JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params });
      return (await session.onClient(line)).actions;
    },
    tells,
    hears: async (...facts: readonly AdapterFact[]) => (await tells(...facts)).frames,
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
  { status: "withdrawn", answer: { result: { stopReason: "cancelled" } } },
  { status: "dropped", answer: { error: { message: "no agy" } } },
  { status: "uncertain", answer: { error: { message: "no agy" } } },
] as const;

test("a prompt no turn took gets its terminal response exactly once", async () => {
  for (const { status, answer } of LEFT) {
    const { input, hears } = await prompted();
    const left = makeFact("x", "input", { payload: { input, status, reason: "no agy" } });
    const [frame, ...more] = await hears(left, left);
    expect(frame, status).toMatchObject({ id: RPC, ...answer });
    expect(more, status).toEqual([]);
  }
});

test("a prompt refused in the turn it opened is answered by that turn's end alone", async () => {
  const { input, hears } = await prompted();
  const [opened, ended] = turn("1:t1", input, "failed", null);
  const dropped = makeFact("x", "input", { payload: { input, status: "dropped", turn: "1:t1" } });
  const frames = await hears(...[opened, dropped, ended].filter((fact) => fact !== undefined));
  expect(frames.map(({ id }) => id)).toEqual([RPC]);
});

const SHARED = [
  { status: "succeeded", reply: "done", joined: { result: { stopReason: "end_turn" } }, unread: "uncertain" },
  { status: "interrupted", reply: null, joined: { result: { stopReason: "cancelled" } }, unread: undefined },
  { status: "failed", reply: null, joined: { error: { message: "failed" } }, unread: "uncertain" },
] as const;

test("a turn's end answers each prompt that joined it, once, and one nobody knows it read", async () => {
  for (const { status, reply, joined, unread } of SHARED) {
    const { input, prompt, hears } = await prompted();
    const steer = await prompt(JOINED_RPC);
    const lost = await prompt(UNREAD_RPC);
    const of = { turn: "1:t1", opener: input };
    const ended = { ...of, contributors: [steer], unconfirmed: [lost], status, reply };
    const end = makeFact("e", "turnEnded", { payload: ended });
    const frames = await hears(
      makeFact("o", "turnOpened", { payload: of }),
      makeFact("i1", "input", { payload: { input: steer, status: "absorbed", turn: "1:t1" } }),
      makeFact("i2", "input", { payload: { input: lost, status: "uncertain", turn: "1:t1" } }),
      end,
    );
    let left: Fields = joined;
    if (unread !== undefined) {
      left = { error: { message: unread } };
    }
    expect(
      frames.filter(({ id }) => id !== undefined),
      status,
    ).toMatchObject([
      { id: RPC, ...joined },
      { id: JOINED_RPC, ...joined },
      { id: UNREAD_RPC, ...left },
    ]);
    const again = await hears(end);
    expect(
      again.filter(({ id }) => id !== undefined),
      status,
    ).toEqual([]);
  }
});

test("a prompt that a turn it did not open let go of is answered then", async () => {
  const { input, prompt, hears } = await prompted();
  const steer = await prompt(JOINED_RPC);
  const frames = await hears(
    makeFact("o", "turnOpened", { payload: { turn: "1:t1", opener: input } }),
    makeFact("i", "input", { payload: { input: steer, status: "withdrawn", turn: "1:t1" } }),
  );
  expect(frames).toMatchObject([{ id: JOINED_RPC, result: { stopReason: "cancelled" } }]);
});

test("a cancel sent before any turn has the prompt stops the turn that gets it, once", async () => {
  const joins = { turn: "1:t1", opener: null };
  for (const isOpener of [true, false]) {
    const { input, cancel, tells } = await prompted();
    expect(await cancel()).toEqual([]);
    let opened = makeFact("o", "turnOpened", { payload: joins });
    let status = "absorbed";
    if (isOpener) {
      opened = makeFact("o", "turnOpened", { payload: { ...joins, opener: input } });
      status = "entered";
    }
    const has = makeFact("i", "input", { payload: { input, status, turn: "1:t1" } });
    const { actions } = await tells(opened, has, has);
    expect(actions.map(({ name, payload }) => [name, payload])).toEqual([["interrupt", { turn: "1:t1" }]]);
  }
});

test("a prompt sent after a cancel is not stopped by it", async () => {
  const { input, prompt, cancel, tells } = await prompted();
  await cancel();
  const left = makeFact("w", "input", { payload: { input, status: "withdrawn" } });
  const next = await prompt(JOINED_RPC);
  const opened = makeFact("o", "turnOpened", { payload: { turn: "1:t1", opener: next } });
  expect((await tells(left, opened)).actions).toEqual([]);
});
