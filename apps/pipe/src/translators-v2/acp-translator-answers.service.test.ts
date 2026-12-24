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

/* An ACP client's prompt gets one answer: from the turn that ran it, or that no turn will. */

const RPC = 7;

/** A client whose prompt the program has, and what each fact told since makes it hear. */
async function prompted(): Promise<{
  readonly input: string;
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
  const params = { sessionId: "s", prompt: [{ type: "text", text: "work" }] };
  const { actions } = await session.onClient(
    JSON.stringify({ jsonrpc: "2.0", id: RPC, method: "session/prompt", params }),
  );
  let seq = 0;
  return {
    input: requireAction(actions).id,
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
