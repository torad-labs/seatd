import { expect, test } from "bun:test";
import { readPipeAction } from "@seatd/protocol/pipe-actions";
import type { AdapterFact, Fields } from "@seatd/protocol/pipe-interfaces.types";
import {
  DESKTOP_FULL_CATALOG,
  factEvent,
  INCOMPATIBLE_CATALOG,
  makeFact,
  parseFrames,
  requireAction,
} from "./_translator-test-fixtures.ts";
import { DESKTOP_REQUIREMENTS, desktopTranslator } from "./desktop-translator.service.ts";
import { translatorContract } from "./pipe-translator.contract.ts";
import type { TranslatorSession } from "./pipe-translator.port.ts";
import { openTranslator } from "./pipe-translator.service.ts";
import { wireObject } from "./translator-wire.policy.ts";

const SEQ_THREE = 3;
const SEQ_FOUR = 4;
const SEQ_FIVE = 5;

async function openDesktop(sessionId: string): Promise<TranslatorSession> {
  const opened = await openTranslator(desktopTranslator({ model: "gem-4-neon", effort: "medium" }), {
    source: `pipe:${sessionId}`,
    sessionId,
    actor: "desktop",
    generation: 1,
    catalog: DESKTOP_FULL_CATALOG,
  });
  if (!opened.ok) {
    throw new Error(opened.negotiation.reason);
  }
  return opened.session;
}

translatorContract("desktopTranslator", {
  create: () => desktopTranslator({ model: "gem-4-neon", effort: "high" }),
  compatibleCatalog: DESKTOP_FULL_CATALOG,
  incompatibleCatalog: INCOMPATIBLE_CATALOG,
  clientLine: JSON.stringify({ type: "user", uuid: "u-contract", message: { role: "user", content: "hi" } }),
  streamEvent: factEvent(
    makeFact("1.1", "turnOpened", { payload: { turn: "1:t1", opener: "u-contract" } }),
    1,
  ),
  staleFactEvent: factEvent(
    makeFact("1.2", "turnEnded", {
      parents: ["1.1"],
      payload: {
        turn: "1:t1",
        opener: "u-contract",
        contributors: [],
        unconfirmed: [],
        status: "succeeded",
        reply: "late",
      },
    }),
    2,
  ),
});

test("desktopTranslator initializes and drives turns and mid-turn steers", async () => {
  const session = await openDesktop("sess-1");
  const initLine = JSON.stringify(
    wireObject([
      ["type", "control_request"],
      ["request_id", "init-1"],
      ["request", { subtype: "initialize" }],
    ]),
  );
  expect(parseFrames((await session.onClient(initLine)).frames).map((frame) => frame.type)).toEqual([
    "control_response",
    "system",
  ]);
  const userLine = JSON.stringify({ type: "user", uuid: "u-1", message: { role: "user", content: "hello" } });
  const steerLine = JSON.stringify({
    type: "user",
    uuid: "u-2",
    message: { role: "user", content: "steer" },
  });
  const userAction = requireAction((await session.onClient(userLine)).actions);
  expect(userAction.name).toBe("input");
  expect(readPipeAction(userAction.pipeAction).ok).toBe(true);
  expect(requireAction((await session.onClient(steerLine)).actions).id).toBe("u-2");

  const openedOut = await session.onStream(
    factEvent(makeFact("f1", "turnOpened", { payload: { turn: "1:t1", opener: "u-1" } }), 1),
  );
  const openedFrames = parseFrames(openedOut.frames);
  expect(openedFrames.map((frame) => frame.type)).toEqual(["user", "system", "command_lifecycle"]);
  expect(openedFrames[0]?.isReplay).toBe(true);
  expect(openedFrames[1]?.state).toBe("running");

  const e1 = await session.onStream(
    factEvent(
      makeFact("f2", "input", {
        parents: ["f1"],
        payload: { input: "u-1", status: "entered", turn: "1:t1" },
      }),
      2,
    ),
  );
  const e2 = await session.onStream(
    factEvent(
      makeFact("f3", "input", {
        parents: ["f1"],
        payload: { input: "u-2", status: "absorbed", turn: "1:t1" },
      }),
      SEQ_THREE,
    ),
  );
  expect(e1.frames).toEqual([]);
  expect(parseFrames(e2.frames)[0]?.uuid).toBe("u-2");
  await session.close();
});

test("desktopTranslator emits assistant text, result frame, and idle state on turnEnded", async () => {
  const session = await openDesktop("sess-end");
  await session.onClient(
    JSON.stringify({ type: "user", uuid: "u-1", message: { role: "user", content: "hello" } }),
  );
  await session.onStream(
    factEvent(makeFact("f1", "turnOpened", { payload: { turn: "1:t1", opener: "u-1" } }), 1),
  );
  const endOut = await session.onStream(
    factEvent(
      makeFact("f5", "turnEnded", {
        parents: ["f1"],
        payload: {
          turn: "1:t1",
          opener: "u-1",
          contributors: ["u-2"],
          unconfirmed: [],
          status: "succeeded",
          reply: "done!",
        },
      }),
      SEQ_FIVE,
    ),
  );
  const endFrames = parseFrames(endOut.frames);
  expect(endFrames.map((frame) => frame.type)).toEqual(["assistant", "result", "system"]);
  expect(endFrames[1]?.user_message_uuid).toBe("u-1");
  expect(endFrames[1]?.is_error).toBe(false);
  expect(DESKTOP_REQUIREMENTS.requiredInterfaces).toEqual(["conversation@1"]);
  await session.close();
});

function permission(prompt: string, call: string, more: Fields, generation = 1): AdapterFact {
  const payload = { prompt, native: "req-perm", call, kind: "permission", owner: "desktop", ...more };
  return makeFact(prompt, "promptOpened", { generation, payload });
}

test("desktopTranslator opens permission cards once and ignores duplicate late answers", async () => {
  const session = await openDesktop("sess-perm");
  const permOpen = await session.onStream(
    factEvent(permission("1:p1", "call-1", { input: { path: "a" } }), SEQ_FOUR),
  );
  expect(parseFrames(permOpen.frames).map((frame) => frame.type)).toEqual(["system", "control_request"]);

  const answer = (requestId: unknown): string =>
    JSON.stringify({
      type: "control_response",
      response: wireObject([
        ["subtype", "success"],
        ["request_id", requestId],
        ["response", { behavior: "allow" }],
      ]),
    });
  const oldId = parseFrames(permOpen.frames)[1]?.request_id;
  const cancelled = await session.replace(2, DESKTOP_FULL_CATALOG);
  expect(parseFrames(cancelled.frames)[0]?.request_id).toBe(oldId);
  const reopened = await session.onStream(
    factEvent(permission("2:p1", "call-2", { callFingerprint: "new", input: { path: "b" } }, 2), SEQ_FIVE),
  );
  const currentId = parseFrames(reopened.frames)[1]?.request_id;
  expect(currentId).not.toBe(oldId);
  expect((await session.onClient(answer(oldId))).actions).toEqual([]);
  const answerLine = answer(currentId);
  const permAction = requireAction((await session.onClient(answerLine)).actions);
  expect(permAction.name).toBe("permission");
  expect(permAction.payload).toMatchObject({
    decision: "allow",
    native: "req-perm",
    call: "call-2",
    callFingerprint: "new",
  });
  expect((await session.onClient(answerLine)).actions).toEqual([]);
  await session.close();
});
