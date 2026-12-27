import { expect, test } from "bun:test";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import type { TranslatorOutput } from "@seatd/protocol/pipe-translators.types";
import { asked, openDesktop, RUNNING, TURN, told, turnEnded, user } from "./_desktop-session.ts";
import {
  DESKTOP_FULL_CATALOG,
  factEvent,
  makeFact,
  parseFrames,
  requireAction,
} from "./_translator-test-fixtures.ts";
import type { TranslatorSession } from "./pipe-translator.port.ts";

/* Everything Desktop sends or asks ends in an answer, also when the program stopped, was replaced or never had it. */

test("a stopped turn keeps what was said and ends as Claude Code ends one, naming a call it cut", async () => {
  const session = await openDesktop();
  expect(
    await told(session, [makeFact("e", "toolEnded", { payload: { call: "c9", result: "ok" } })]),
  ).toEqual([]);
  const frames = await told(session, [
    makeFact("open", "turnOpened", { payload: RUNNING }),
    makeFact("call", "toolStarted", {
      payload: { call: "c1", tool: "Bash", turn: TURN, input: { command: "ls" } },
    }),
    makeFact("lost", "toolEnded", { payload: { call: "c1", result: "lost" } }),
    turnEnded({ status: "interrupted", detail: "Working on" }),
  ]);
  const messages = frames.map((frame) => frame.message).filter(isObject);
  expect(messages.map(({ role, content }) => ({ role, content }))).toEqual([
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
    errors: ["[ede_diagnostic] interrupted"],
    ...Object.fromEntries([["terminal_reason", "aborted_tools"]]),
  });
  const next = await told(session, [
    makeFact("open2", "turnOpened", { payload: { turn: "1:t2", opener: null } }),
    turnEnded({ turn: "1:t2", opener: null, status: "interrupted" }),
  ]);
  expect(next.find((frame) => frame.type === "result")?.terminal_reason).toBe("aborted_streaming");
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
  test(`when ${how}, Desktop ends the open turn, unrun message and pending controls once each`, async () => {
    const session = await openDesktop();
    await session.onClient(user("u-1"));
    await told(session, [
      makeFact("o", "turnOpened", { payload: RUNNING }),
      makeFact("i", "input", { payload: { input: "u-1", status: "entered", turn: TURN } }),
    ]);
    await session.onClient(user("u-2"));
    await session.onClient(asked("m-1", { subtype: "set_model", model: "gem-4-carbon" }));
    await session.onClient(user("u-clear", "/clear"));
    const frames = parseFrames((await leave(session)).frames);
    const [running, idle, unrun, ...controls] = frames;
    expect([running?.user_message_uuid, idle?.state, unrun?.user_message_uuid]).toEqual([
      "u-1",
      "idle",
      "u-2",
    ]);
    expect([running?.is_error, unrun?.is_error]).toEqual([true, true]);
    expect(controls.map((frame) => frame.type)).toEqual(["control_response", "result"]);
    expect(controls[0]?.response).toMatchObject({
      subtype: "error",
      ...Object.fromEntries([["request_id", "m-1"]]),
    });
    expect(controls[1]?.user_message_uuid).toBe("u-clear");
    expect(controls[1]?.is_error).toBe(true);
    const late = [
      turnEnded({ status: "succeeded", reply: "late" }),
      makeFact("d", "input", {
        payload: { input: "u-2", status: "dropped" },
      }),
    ];
    expect(await told(session, late)).toEqual([]);
    expect((await session.close()).frames).toEqual([]);
  });
}

test("a message answered as not run is not answered again by a turn that runs it after all", async () => {
  const session = await openDesktop();
  await session.onClient(user("u-1"));
  await session.replace(2, DESKTOP_FULL_CATALOG);
  const turn = { turn: "2:t1", opener: "u-1" };
  const frames = await told(session, [
    makeFact("o", "turnOpened", { generation: 2, payload: turn }),
    makeFact("e", "turnEnded", {
      generation: 2,
      payload: { ...turn, contributors: [], unconfirmed: [], status: "succeeded", reply: "done" },
    }),
  ]);
  const result = frames.find((frame) => frame.type === "result");
  expect(result?.result).toBe("done");
  expect(result).not.toHaveProperty("user_message_uuid");
});

test("a call that came without its input is refused, with no card to approve, and the transcript says why", async () => {
  const session = await openDesktop();
  const opened = await session.onStream(
    factEvent(
      makeFact("p", "promptOpened", {
        payload: {
          prompt: "1:p1",
          native: "n-1",
          call: "c-1",
          kind: "permission",
          owner: "desktop",
          title: "Deploy the site",
        },
      }),
      1,
    ),
  );
  expect(parseFrames(opened.frames).map(({ type, content }) => [type, content])).toEqual([
    ["system", 'Refused "Deploy the site": the program did not say what it would run.'],
  ]);
  expect(requireAction(opened.actions)).toMatchObject({
    name: "permission",
    payload: { decision: "deny", native: "n-1", call: "c-1" },
  });
});

test("a /clear asked while one is under way joins it, and each gets the answer of that one under its own id", async () => {
  for (const end of ["cleared", "closed"]) {
    const session = await openDesktop();
    const clear = requireAction((await session.onClient(user("c-1", "/clear"))).actions);
    for (const id of ["c-2", "c-1", "c-2"]) {
      expect(await session.onClient(user(id, "/clear")), end).toMatchObject({ frames: [], actions: [] });
    }
    let output: TranslatorOutput;
    if (end === "cleared") {
      const receipt = { sender: "desktop", id: clear.id, generation: 1, seq: 1, outcome: "applied" } as const;
      await session.onStream({ kind: "outcome", child: 1, seq: 1, at: 1, receipt });
      output = await session.replace(2, DESKTOP_FULL_CATALOG);
    } else {
      output = await session.close();
    }
    const results = parseFrames(output.frames).filter((frame) => frame.type === "result");
    expect(
      results.map((frame) => [frame.user_message_uuid, frame.subtype === "success"]),
      end,
    ).toEqual([
      ["c-1", end === "cleared"],
      ["c-2", end === "cleared"],
    ]);
    await session.close();
  }
});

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
