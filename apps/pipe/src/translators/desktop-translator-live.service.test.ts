import { expect, test } from "bun:test";
import type { AdapterFact, Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import {
  asked,
  LIVE_CATALOG,
  openDesktop,
  RUNNING,
  TURN,
  told,
  turnEnded,
  user,
} from "./_desktop-session.ts";
import {
  factEvent,
  fieldOfFirst,
  makeFact,
  parseFrames,
  requireAction,
} from "./_translator-test-fixtures.ts";
import type { TranslatorSession } from "./pipe-translator.port.ts";

/*
 * What Desktop is shown while the model writes, and what the end of a turn adds to it. A whole turn, beside the one
 * the bridge shows, is in `desktop-translator-parity.service.test.ts`.
 */

const OPENED = makeFact("open", "turnOpened", { payload: RUNNING });
const LATE = 200;
const NEXT_BEAT = 102;
const BILLED = 10;
const IN_CONTEXT = 50;
const TOOK_MS = 40;

function said(text: string, kind = "text", turn = TURN): AdapterFact {
  return makeFact(`said-${text}`, "said", { payload: { turn, kind, text }, parents: ["open"] });
}

function used(more: Fields): AdapterFact {
  const payload = {
    quantity: BILLED,
    unit: "tokens",
    scope: TURN,
    measurement: "tokens",
    mode: "incremental",
  };
  return makeFact("use", "usage", { payload: { ...payload, provenance: "p", ...more }, parents: ["open"] });
}

/** What the frames say, committed blocks in quotes and live text as it came. */
function shown(frames: readonly Fields[]): readonly unknown[] {
  return frames.flatMap((frame) => {
    if (frame.type === "stream_event" && isObject(frame.event) && isObject(frame.event.delta)) {
      const { text, thinking, partial_json: input, stop_reason: reason } = frame.event.delta;
      return [text ?? thinking ?? input ?? reason];
    }
    if (frame.type === "assistant" && isObject(frame.message) && Array.isArray(frame.message.content)) {
      return frame.message.content.filter(isObject).map((block) => `"${String(block.text ?? block.type)}"`);
    }
    if (frame.type === "result") {
      return [`result ${String(frame.result)}`];
    }
    return [];
  });
}

function live(): Promise<TranslatorSession> {
  return openDesktop(LIVE_CATALOG);
}

test("live speech belongs only to its open turn and never duplicates the final reply", async () => {
  const session = await live();
  const first = await told(session, [
    OPENED,
    said("Two "),
    said("files."),
    turnEnded({ status: "succeeded", reply: "Two files." }),
  ]);
  expect(shown(first)).toEqual(["Two ", "files.", '"Two files."', "end_turn", "result Two files."]);
  const second = await told(session, [OPENED, turnEnded({ status: "succeeded", reply: "Two files." })]);
  expect(shown(second)).toEqual(['"Two files."', "result Two files."]);
  expect(await told(session, [said("late")])).toEqual([]);
  const next = makeFact("open2", "turnOpened", { payload: { turn: "1:t2", opener: null } });
  expect(shown(await told(session, [next, said("late"), said("mine", "text", "1:t2")]))).toEqual(["mine"]);
});

test("a message the program says is whole is closed there, and what the model writes next is another", async () => {
  const session = await live();
  const whole = makeFact("whole", "said", { payload: { turn: TURN, kind: "text", text: "", isEnd: true } });
  const call = makeFact("call", "toolStarted", { payload: { call: "c1", tool: "Bash", turn: TURN } });
  const frames = await told(session, [
    OPENED,
    said("Thrown away."),
    whole,
    // Said again, with no message open, it closes nothing.
    whole,
    said("Looking."),
    call,
    whole,
    said("Done."),
    turnEnded({ status: "succeeded", reply: "Done." }),
  ]);
  expect(shown(frames)).toEqual([
    "Thrown away.",
    '"Thrown away."',
    "pause_turn",
    "Looking.",
    '"Looking."',
    "{}",
    '"tool_use"',
    "tool_use",
    "Done.",
    '"Done."',
    "end_turn",
    "result Done.",
  ]);
});

test("a reply after a call counts as unsaid though the turn spoke before the call", async () => {
  const session = await live();
  const frames = await told(session, [
    OPENED,
    said("Looking."),
    makeFact("call", "toolStarted", { payload: { call: "c1", tool: "Bash", turn: TURN } }),
    makeFact("done", "toolEnded", { payload: { call: "c1", result: "ok", output: "a" } }),
    turnEnded({ status: "succeeded", reply: "Done." }),
  ]);
  expect(shown(frames)).toEqual([
    "Looking.",
    '"Looking."',
    "{}",
    '"tool_use"',
    "tool_use",
    '"Done."',
    "result Done.",
  ]);
});

test("a page gets the app's data whole or not at all, and the call always keeps the program's own text", async () => {
  const content = [{ type: "text", text: "Two files:" }];
  const structuredContent = { files: 2 };
  const app = { content, mcpMeta: { structuredContent } };
  const ended = { result: "ok", output: "Two files: read", app };
  const session = await live();
  const frames = await told(session, [
    OPENED,
    makeFact("one", "toolStarted", { payload: { call: "c1", tool: "mcp__editor__show", turn: TURN } }),
    makeFact("whole", "toolEnded", { payload: { call: "c1", ...ended } }),
    makeFact("two", "toolStarted", { payload: { call: "c2", tool: "mcp__editor__show", turn: TURN } }),
    makeFact("cut", "toolEnded", { payload: { call: "c2", ...ended, isClipped: true } }),
  ]);
  const results = frames.filter((frame) => frame.type === "user");
  expect(results.map((frame) => frame.tool_use_result)).toEqual([{ content, structuredContent }, undefined]);
  for (const result of results) {
    expect(result.message).toMatchObject({ content: [{ type: "tool_result", content: "Two files: read" }] });
  }
});

test("a reply to a message read mid-turn is shown unless it was shown as it was written", async () => {
  const read = makeFact("in", "input", { payload: { input: "u-2", status: "absorbed", turn: TURN } });
  const answered = turnEnded({ status: "succeeded", reply: "New answer", contributors: ["u-2"] });
  const unshown = await live();
  await unshown.onClient(user("u-1"));
  await unshown.onClient(user("u-2"));
  const late = await told(unshown, [OPENED, said("Old answer"), read, answered]);
  expect(shown(late).slice(shown(late).indexOf('"Old answer"'))).toEqual([
    '"Old answer"',
    "pause_turn",
    '"New answer"',
    "result New answer",
  ]);
  // The words before the message end like the reply, and are not it.
  const alike = await live();
  await alike.onClient(user("u-1"));
  await alike.onClient(user("u-2"));
  const both = await told(alike, [OPENED, said("Not the New answer"), read, answered]);
  expect(shown(both).slice(-2)).toEqual(['"New answer"', "result New answer"]);
  // Confirmed only as the turn ends, the message changes nothing of what was shown before it.
  const already = await live();
  await already.onClient(user("u-1"));
  await already.onClient(user("u-2"));
  const once = await told(already, [OPENED, said("New answer"), read, answered]);
  expect(shown(once)).toEqual(["New answer", '"New answer"', "pause_turn", "result New answer"]);
});

test("a message the program was cut off in is closed before Desktop hears the turn is over", async () => {
  const session = await live();
  await told(session, [OPENED, said("Half a")]);
  const gone = parseFrames((await session.replace(2, LIVE_CATALOG)).frames);
  expect(shown(gone).slice(0, 2)).toEqual(['"Half a"', "end_turn"]);
  // Nothing of it is left in the next message.
  const next = await told(session, [
    makeFact("open2", "turnOpened", { generation: 2, payload: { turn: "2:t1", opener: null } }),
    makeFact("s", "said", { generation: 2, payload: { turn: "2:t1", kind: "text", text: "New" } }),
  ]);
  expect(shown(next)).toEqual(["New"]);
});

test("Desktop is told that the model still thinks once a second, not with every piece", async () => {
  const session = await live();
  const beats: number[] = [];
  await session.onStream(factEvent(OPENED, 1));
  for (let seq = 2; seq <= LATE; seq += 1) {
    const { frames } = await session.onStream(factEvent(said("hm", "thinking"), seq));
    if (parseFrames(frames).some((frame) => frame.subtype === "thinking_tokens")) {
      beats.push(seq);
    }
  }
  // The stream's clock runs ten milliseconds a line here.
  expect(beats).toEqual([2, NEXT_BEAT]);
});

test("a result says what its own turn used, and nothing of what another one did", async () => {
  const session = await live();
  const parts = { input: 7, output: 3, cacheRead: 2, cacheWritten: 1 };
  const first = await told(session, [
    OPENED,
    used({ model: "gem", parts }),
    used({ measurement: "context", quantity: IN_CONTEXT, limit: 1000, model: "gem" }),
    used({ measurement: "time", quantity: TOOK_MS, unit: "ms" }),
    turnEnded({ status: "succeeded", reply: "" }),
  ]);
  expect(first.find((frame) => frame.type === "result")).toMatchObject({
    modelUsage: {
      gem: { inputTokens: 7, outputTokens: 3, cacheReadInputTokens: 2, contextWindow: 1000 },
    },
    ...Object.fromEntries([
      ["seatd_usage_tokens", BILLED],
      ["seatd_context_tokens", IN_CONTEXT],
      ["duration_ms", TOOK_MS],
    ]),
  });
  const second = await told(session, [
    makeFact("open2", "turnOpened", { payload: { turn: "1:t2", opener: null } }),
    used({ quantity: 99 }),
    turnEnded({ turn: "1:t2", opener: null, status: "succeeded", reply: "" }),
  ]);
  const result = second.find((frame) => frame.type === "result");
  expect([result?.type, result?.seatd_usage_tokens, result?.usage]).toEqual(["result", undefined, undefined]);
});

test("Desktop hears why the program did not take a mode, and that another has none to take", async () => {
  const setMode = Object.fromEntries([["set_mode", { type: "object" } as const]]);
  const session = await openDesktop({ ...LIVE_CATALOG, actions: { ...LIVE_CATALOG.actions, ...setMode } });
  const request = { subtype: "set_permission_mode", mode: "plan" };
  const change = await session.onClient(asked("m-1", request));
  expect(change.frames).toEqual([]);
  expect(requireAction(change.actions)).toMatchObject({ name: "set_mode", payload: { value: "plan" } });
  const refused = await session.onStream({
    kind: "outcome",
    child: 1,
    seq: 1,
    at: 1,
    receipt: {
      sender: "desktop",
      id: "m-1",
      generation: 1,
      seq: 1,
      outcome: "refused",
      reason: "driver_refused",
      failure: { kind: "refused", words: "agy has no plan mode" },
    },
  });
  expect(fieldOfFirst(refused.frames, "response", "error")).toBe("agy has no plan mode");
  const unable = await (await live()).onClient(asked("m-2", request));
  expect(fieldOfFirst(unable.frames, "response", "subtype")).toBe("error");
});
