import { expect, test } from "bun:test";
import type { AdapterFact, Fields } from "@seatd/protocol/pipe-interfaces.types";
import type { TranslatorOutput } from "@seatd/protocol/pipe-translators.types";
import {
  DESKTOP_FULL_CATALOG,
  factEvent,
  fieldOfFirst,
  makeFact,
  parseFrames,
  requireAction,
} from "./_translator-test-fixtures.ts";
import { desktopTranslator } from "./desktop-translator.service.ts";
import type { TranslatorSession } from "./pipe-translator.port.ts";
import { openTranslator } from "./pipe-translator.service.ts";

/* Everything Desktop sends or asks ends in an answer, also when the program stopped, was replaced or never had it. */

const TURN = "1:t1";
const RUNNING: Fields = { turn: TURN, opener: "u-1" };

async function openDesktop(): Promise<TranslatorSession> {
  const opened = await openTranslator(desktopTranslator({ model: "gem-4-neon" }), {
    source: "pipe:endings",
    sessionId: "endings",
    actor: "desktop",
    generation: 1,
    catalog: DESKTOP_FULL_CATALOG,
  });
  if (!opened.ok) {
    throw new Error(opened.negotiation.reason);
  }
  return opened.session;
}

function user(uuid: string, content = "hello"): string {
  return JSON.stringify({ type: "user", uuid, message: { role: "user", content } });
}

function asked(id: string, request: Fields): string {
  return JSON.stringify({ type: "control_request", ...Object.fromEntries([["request_id", id]]), request });
}

async function told(session: TranslatorSession, facts: readonly AdapterFact[]): Promise<Fields[]> {
  const frames: string[] = [];
  for (const [at, fact] of facts.entries()) {
    frames.push(...(await session.onStream(factEvent(fact, at + 1))).frames);
  }
  return parseFrames(frames);
}

function turnEnded(more: Fields): AdapterFact {
  const payload = { ...RUNNING, contributors: [], unconfirmed: [], reply: null, ...more };
  return makeFact("end", "turnEnded", { payload });
}

test("a stopped turn keeps what was said and ends as Claude Code ends one, naming a call it cut", async () => {
  const session = await openDesktop();
  const frames = await told(session, [
    makeFact("open", "turnOpened", { payload: RUNNING }),
    makeFact("call", "toolStarted", {
      payload: { call: "c1", tool: "Bash", turn: TURN, input: { command: "ls" } },
    }),
    makeFact("lost", "toolEnded", { payload: { call: "c1", result: "lost" } }),
    turnEnded({ status: "interrupted", detail: "Working on" }),
  ]);
  expect(frames.map((frame) => frame.message).filter((message) => message !== undefined)).toEqual([
    { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "Bash", input: { command: "ls" } }] },
    {
      role: "user",
      content: [
        {
          type: "tool_result",
          content: "The turn ended while this call was still running.",
          ...Object.fromEntries([
            ["tool_use_id", "c1"],
            ["is_error", false],
          ]),
        },
      ],
    },
    { role: "assistant", content: [{ type: "text", text: "Working on" }] },
  ]);
  expect(frames.find((frame) => frame.type === "result")).toMatchObject({
    subtype: "error_during_execution",
    errors: ["interrupted"],
    ...Object.fromEntries([["terminal_reason", "aborted_tools"]]),
  });
});

test("a turn after one that was cut is not said to be cut", async () => {
  const session = await openDesktop();
  await told(session, [
    makeFact("open", "turnOpened", { payload: RUNNING }),
    makeFact("call", "toolStarted", { payload: { call: "c1", tool: "Bash", turn: TURN } }),
    makeFact("lost", "toolEnded", { payload: { call: "c1", result: "lost" } }),
    turnEnded({ status: "interrupted" }),
  ]);
  const next = await told(session, [
    makeFact("open2", "turnOpened", { payload: { turn: "1:t2", opener: null } }),
    turnEnded({ turn: "1:t2", opener: null, status: "interrupted" }),
  ]);
  expect(next.find((frame) => frame.type === "result")?.terminal_reason).toBe("aborted_streaming");
});

test("a result for a call Desktop was never shown is not shown", async () => {
  const session = await openDesktop();
  expect(
    await told(session, [makeFact("e", "toolEnded", { payload: { call: "c9", result: "ok" } })]),
  ).toEqual([]);
});

test("a Stop before the turn opens interrupts the turn of the message it reached, once, and no later one", async () => {
  const session = await openDesktop();
  await session.onClient(user("u-1"));
  const stop = await session.onClient(asked("stop-1", { subtype: "interrupt" }));
  expect(fieldOfFirst(stop.frames, "response", "subtype")).toBe("success");
  expect(stop.actions).toEqual([]);
  await session.onClient(user("u-2"));
  const opened = await session.onStream(factEvent(makeFact("o1", "turnOpened", { payload: RUNNING }), 1));
  expect(requireAction(opened.actions)).toMatchObject({ name: "interrupt", payload: { turn: TURN } });
  await told(session, [turnEnded({ status: "interrupted" })]);
  const later = await session.onStream(
    factEvent(makeFact("o2", "turnOpened", { payload: { turn: "1:t2", opener: "u-2" } }), 2),
  );
  expect(later.actions).toEqual([]);
});

test("a Stop still holds for its message when the program is replaced before the turn opens", async () => {
  const session = await openDesktop();
  await session.onClient(user("u-1"));
  await session.onClient(asked("stop-1", { subtype: "interrupt" }));
  await session.replace(2, DESKTOP_FULL_CATALOG);
  const payload = { turn: "2:t1", opener: "u-1" };
  const opened = await session.onStream(
    factEvent(makeFact("o1", "turnOpened", { generation: 2, payload }), 1),
  );
  expect(requireAction(opened.actions)).toMatchObject({ name: "interrupt", payload: { turn: "2:t1" } });
});

const LEAVES: readonly {
  readonly how: string;
  leave(session: TranslatorSession): Promise<TranslatorOutput>;
}[] = [
  {
    how: "replaced",
    leave: (session: TranslatorSession): Promise<TranslatorOutput> =>
      session.replace(2, DESKTOP_FULL_CATALOG),
  },
  { how: "closed", leave: (session: TranslatorSession): Promise<TranslatorOutput> => session.close() },
];

for (const { how, leave } of LEAVES) {
  test(`what Desktop still waits on is answered when the program is ${how}`, async () => {
    const session = await openDesktop();
    await session.onClient(asked("m-1", { subtype: "set_model", model: "gem-4-carbon" }));
    await session.onClient(user("u-clear", "/clear"));
    const frames = parseFrames((await leave(session)).frames);
    expect(frames.map((frame) => frame.type)).toEqual(["control_response", "result"]);
    expect(frames[0]?.response).toMatchObject({
      subtype: "error",
      ...Object.fromEntries([["request_id", "m-1"]]),
    });
    expect(frames[1]?.user_message_uuid).toBe("u-clear");
    expect(frames[1]?.is_error).toBe(true);
  });
}

test("what did not go through is answered under its own id, or said in the transcript when it has none", async () => {
  const session = await openDesktop();
  await session.onClient(user("u-1"));
  await session.onClient(asked("m-1", { subtype: "set_model", model: "gem-4-carbon" }));
  const reason = "the action is too large";
  const refusals = [{ id: "u-1", reason }, { id: "m-1", reason }, { reason }];
  const frames = refusals.flatMap((refusal) => parseFrames(session.onRefused(refusal)?.frames ?? []));
  expect(frames.map(({ type, subtype }) => [type, subtype])).toEqual([
    ["result", "error_during_execution"],
    ["control_response", undefined],
    ["system", "informational"],
  ]);
  expect(frames[0]?.user_message_uuid).toBe("u-1");
  expect(frames[2]?.content).toBe(`Not sent: ${reason}`);
});

test("a message the program dropped ends as one no turn ran", async () => {
  const session = await openDesktop();
  await session.onClient(user("u-1"));
  const dropped = makeFact("d", "input", { payload: { input: "u-1", status: "dropped" } });
  const [frame] = await told(session, [dropped]);
  expect(frame?.user_message_uuid).toBe("u-1");
  expect(frame?.num_turns).toBe(0);
  expect(await told(session, [dropped])).toEqual([]);
});

test("a message another seat sent is not reported as one of Desktop's own", async () => {
  const session = await openDesktop();
  await session.onClient(
    JSON.stringify({ type: "user", uuid: "u-1", seatdInbox: true, message: { role: "user", content: "hi" } }),
  );
  const frames = await told(session, [
    makeFact("a", "input", { payload: { input: "u-1", status: "accepted" } }),
    makeFact("o", "turnOpened", { payload: RUNNING }),
  ]);
  expect(frames.map((frame) => frame.type)).toEqual(["user", "system"]);
});
