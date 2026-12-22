import { expect, test } from "bun:test";
import { controlLine, updateEnvelope } from "../acp/_acp-fake.ts";
import {
  askPermission,
  barrier,
  CANCELLED,
  callTool,
  END_TURN,
  readStep,
  say,
  think,
} from "../acp/_acp-interaction-scene.ts";
import { waitUntil } from "../acp/_acp-wait.ts";
import type { JsonRecord } from "../acp/acp.types.ts";
import { recordField, stringField } from "../acp/acp-json.policy.ts";
import { compared, framesApart, linesOf } from "./_desktop-comparison.ts";
import type { DesktopRoute } from "./_desktop-routes.ts";
import { ended, FIRST, MODEL, message, NO_WINDOW, SAYS_REPLY, SECOND, started } from "./_desktop-scenario.ts";

/*
 * What Desktop is shown by the `desktop` translator beside what the bridge shows it, for the same `agy` doing the same
 * things. `-` is a line only the bridge shows and `+` one only the translator does, in the order Desktop would see
 * them. Those lists are what the translator still lacks before Desktop can move to it: a gap that closes takes its
 * line out of a list here, and a new one fails. What `agy` is told has no list, since it must be the same on both.
 */

const PERMISSION = 41;
const INTERNAL_ERROR = -32_603;

const WINDOW = 1_000_000;
const IN_CONTEXT = 5200;

/** Desktop asks each in turn, once the one before it is answered. */
async function askEach(route: DesktopRoute, requests: readonly JsonRecord[]): Promise<void> {
  for (const request of requests) {
    const id = stringField(request, "subtype") ?? "";
    await route.say(controlLine(id, request));
    await waitUntil(() => linesOf(route).some((line) => line.endsWith(` for ${id}`)), `the answer to ${id}`);
  }
}

test("a turn that thinks, speaks, calls a tool and answers", async () => {
  const { gaps, fields, told } = await compared(async (route) => {
    const [agy] = route.scene.agys;
    await started(route, "List them");
    think(agy, "Which folder?");
    say(agy, "Let me look.");
    callTool(agy, "call-1");
    say(agy, "There are ");
    say(agy, "two files.");
    await barrier(agy);
    route.scene.prompts[0]?.resolve(END_TURN);
    await ended(route);
  });
  expect(told.translator).toEqual(told.bridge);
  expect(fields).toEqual([`ended ${FIRST} success: ${SAYS_REPLY} ${NO_WINDOW}`]);
  expect(gaps).toEqual([]);
});

test("a call Desktop approves as it was shown", async () => {
  const { gaps, fields, told } = await compared(async (route) => {
    const [agy] = route.scene.agys;
    await started(route, "Write it");
    askPermission(agy, PERMISSION, "call-2");
    await waitUntil(() => route.shown.some((line) => line.type === "control_request"), "the card");
    const card = route.shown.find((line) => line.type === "control_request") ?? {};
    const input = recordField(recordField(card, "request"), "input") ?? {};
    const id = Object.fromEntries([["request_id", stringField(card, "request_id") ?? ""]]);
    const response = { subtype: "success", ...id, response: { behavior: "allow", updatedInput: input } };
    await route.say({ type: "control_response", response });
    await waitUntil(() => agy?.replies.some((reply) => reply.id === PERMISSION) === true, "agy was answered");
    route.scene.prompts[0]?.resolve(END_TURN);
    await ended(route);
  });
  expect(told.translator).toEqual(told.bridge);
  expect(fields).toEqual([`ended ${FIRST} success: ${NO_WINDOW}`]);
  // The same thing said of a call the turn's end cut off, which the translator says of any program.
  expect(gaps).toEqual([
    '- result of call-2 "The turn ended while agy was still running this call."',
    '+ result of call-2 "The turn ended while this call was still running."',
  ]);
});

test("a turn Desktop stops", async () => {
  const { gaps, fields, told } = await compared(async (route) => {
    const [agy] = route.scene.agys;
    await started(route, "Go");
    say(agy, "Working");
    await barrier(agy);
    await route.settled();
    await route.say(controlLine("stop-1", { subtype: "interrupt" }));
    await waitUntil(() => agy?.calls.some((call) => call.method === "session/cancel") === true, "the stop");
    route.scene.prompts[0]?.resolve(CANCELLED);
    await ended(route);
  });
  expect(told.translator).toEqual(told.bridge);
  expect(fields).toEqual([`ended ${FIRST} error_during_execution: ${NO_WINDOW}`]);
  expect(gaps).toEqual([]);
});

test("a turn agy fails", async () => {
  const { gaps, fields, told } = await compared(async (route) => {
    await started(route, "Go");
    route.scene.prompts[0]?.resolve({ kind: "refused", code: INTERNAL_ERROR, message: "the model is down" });
    await ended(route);
  });
  expect(told.translator).toEqual(told.bridge);
  expect(fields).toEqual([`ended ${FIRST} success: ${NO_WINDOW}`]);
  expect(gaps).toEqual([]);
});

test("a second message while the first runs", async () => {
  const { gaps, fields, told } = await compared(async (route) => {
    const [agy] = route.scene.agys;
    await started(route, "Go");
    say(agy, "Working");
    await barrier(agy);
    await route.settled();
    await route.say(message(SECOND, "And this"));
    await waitUntil(() => route.scene.prompts.length === 2, "agy has the second message");
    route.scene.prompts.at(-1)?.resolve(END_TURN);
    await ended(route);
  });
  expect(told.translator).toEqual(told.bridge);
  expect(fields).toEqual([`ended ${FIRST} success: ${SAYS_REPLY} ${NO_WINDOW}`]);
  expect(gaps).toEqual([]);
});

test("a second message agy is seen to read while the first runs", async () => {
  const { gaps, fields, told } = await compared(async (route) => {
    const [agy] = route.scene.agys;
    await started(route, "Go");
    say(agy, "Working");
    await barrier(agy);
    await route.settled();
    await route.say(message(SECOND, "And this"));
    await waitUntil(() => route.scene.prompts.length === 2, "agy has the second message");
    route.scene.wakeup.emit(readStep(route.scene, 2));
    await waitUntil(() => linesOf(route).includes(`echo ${SECOND}`), "Desktop was shown it was read");
    say(agy, "Both done");
    await barrier(agy);
    route.scene.prompts.at(-1)?.resolve(END_TURN);
    await ended(route);
  });
  expect(told.translator).toEqual(told.bridge);
  expect(fields).toEqual([`ended ${FIRST} success: ${SAYS_REPLY} ${NO_WINDOW}`]);
  expect(gaps).toEqual([]);
});

test("an attempt agy throws away, and the one it makes after it", async () => {
  const { gaps, fields, told } = await compared(async (route) => {
    const [agy] = route.scene.agys;
    await started(route, "Go");
    say(agy, "First attempt.");
    await barrier(agy);
    const thrownAway = { thinking: "", content: "First attempt.", toolCalls: [], usage: undefined };
    route.scene.wakeup.emit({ kind: "planner", ...thrownAway, isDiscarded: true });
    await waitUntil(() => linesOf(route).includes('text "First attempt."'), "the attempt was closed");
    say(agy, "Second attempt.");
    await barrier(agy);
    route.scene.prompts[0]?.resolve(END_TURN);
    await ended(route);
    expect(linesOf(route)).toContain('text "Second attempt."');
  });
  expect(told.translator).toEqual(told.bridge);
  expect(fields).toEqual([`ended ${FIRST} success: ${SAYS_REPLY} ${NO_WINDOW}`]);
  expect(gaps).toEqual([]);
});

test("tokens agy counts by kind and gives no total of", async () => {
  const { gaps, fields } = await compared(async (route) => {
    await started(route, "Go");
    const usage = { inputTokens: 5000 };
    route.scene.prompts[0]?.resolve({ kind: "result", result: { stopReason: "end_turn", usage } });
    await ended(route);
  });
  expect(fields).toEqual([`ended ${FIRST} success: ${NO_WINDOW}`]);
  expect(gaps).toEqual([]);
});

test("what a turn used, and what the session says of it afterwards", async () => {
  const { gaps, fields, told } = await compared(async (route) => {
    const [agy] = route.scene.agys;
    await started(route, "Go");
    agy?.emit(updateEnvelope({ sessionUpdate: "usage_update", size: WINDOW, used: IN_CONTEXT }));
    await barrier(agy);
    const usage = { inputTokens: 5000, outputTokens: 40, cachedReadTokens: 1000, totalTokens: 6040 };
    route.scene.prompts[0]?.resolve({ kind: "result", result: { stopReason: "end_turn", usage } });
    await ended(route);
    await askEach(route, [{ subtype: "get_usage" }, { subtype: "get_context_usage" }]);
  });
  expect(told.translator).toEqual(told.bridge);
  expect(fields).toEqual([]);
  expect(gaps).toEqual([]);
});

test("what Desktop changes", async () => {
  const { gaps, fields, told } = await compared(async (route) => {
    await started(route, "Go");
    route.scene.prompts[0]?.resolve(END_TURN);
    await ended(route);
    await askEach(route, [
      { subtype: "set_model", model: MODEL },
      { subtype: "apply_flag_settings", settings: { effortLevel: "high" } },
      { subtype: "set_permission_mode", mode: "plan" },
      { subtype: "get_settings" },
    ]);
  });
  expect(told.translator).toEqual(told.bridge);
  // The translator also says what is in force now.
  expect(fields).toEqual([
    `ended ${FIRST} success: ${NO_WINDOW}`,
    "success for set_model: +response.response.model",
    "success for apply_flag_settings: +response.response.effortLevel",
  ]);
  expect(gaps).toEqual([]);
});

test("what Desktop asks the session", async () => {
  const { gaps, fields, told } = await compared(async (route) => {
    await askEach(route, [
      { subtype: "get_settings" },
      { subtype: "get_context_usage" },
      { subtype: "get_usage" },
      { subtype: "mcp_status" },
      { subtype: "stop_task", ...Object.fromEntries([["task_id", "none"]]) },
      { subtype: "future_thing" },
    ]);
  });
  // The bridge has started `agy` before Desktop asks for anything; an adapter starts it for the first message.
  expect(told.translator).toEqual([]);
  expect(fields).toEqual([
    "success for get_context_usage: ~response.response.categories ~response.response.maxTokens ~response.response.rawMaxTokens",
    "error for stop_task: ~response.error",
    "error for future_thing: ~response.error",
  ]);
  // No fact carries the MCP servers the program runs with.
  expect(gaps).toEqual(["- success for mcp_status", "+ error for mcp_status"]);
});

test("a live message that is not whole, or names another block, is a difference, and how it was cut is none", async () => {
  const shown: (readonly JsonRecord[])[] = [];
  await compared(async (route) => {
    const [agy] = route.scene.agys;
    await started(route, "Go");
    think(agy, "Hm");
    say(agy, "Two ");
    say(agy, "files.");
    await barrier(agy);
    route.scene.prompts[0]?.resolve(END_TURN);
    await ended(route);
    shown.push([...route.shown]);
  });
  const [whole = []] = shown;
  const kindOf = (frame: JsonRecord): unknown => recordField(frame, "event")?.type;
  const without = (kind: string): readonly JsonRecord[] => whole.filter((frame) => kindOf(frame) !== kind);
  expect(framesApart(whole, without("message_stop"))).toEqual({ gaps: ["- live message_stop"], fields: [] });
  expect(framesApart(whole, without("content_block_stop")).gaps).toEqual([
    "- live content_block_stop 0",
    "- live content_block_stop 1",
  ]);
  const misnumbered = whole.map((frame) => ({
    ...frame,
    event: { ...recordField(frame, "event"), index: 0 },
  }));
  expect(framesApart(whole, misnumbered).gaps).not.toEqual([]);
  // The same text in one piece.
  const pieces = whole.filter((frame) => JSON.stringify(frame).includes("text_delta"));
  const joined = whole.flatMap((frame) => {
    if (frame === pieces[1]) {
      return [];
    }
    if (frame === pieces[0]) {
      const event = { ...recordField(frame, "event"), delta: { type: "text_delta", text: "Two files." } };
      return [{ ...frame, event }];
    }
    return [frame];
  });
  expect(pieces).toHaveLength(2);
  // A later piece that is not what the first was, or that holds its text elsewhere.
  for (const delta of [
    { type: "other_delta", text: "files." },
    { type: "text_delta", thinking: "files." },
  ]) {
    const mistyped = whole.map((frame) => {
      if (frame !== pieces[1]) {
        return frame;
      }
      return { ...frame, event: { ...recordField(frame, "event"), delta } };
    });
    expect(framesApart(whole, mistyped).gaps).not.toEqual([]);
  }
  expect(framesApart(whole, joined)).toEqual({ gaps: [], fields: [] });
});
