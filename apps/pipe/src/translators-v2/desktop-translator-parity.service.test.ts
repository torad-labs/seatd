import { expect, test } from "bun:test";
import { controlLine } from "../acp/_acp-fake.ts";
import {
  askPermission,
  barrier,
  CANCELLED,
  callTool,
  END_TURN,
  results,
  say,
  think,
} from "../acp/_acp-interaction-scene.ts";
import { waitUntil } from "../acp/_acp-wait.ts";
import type { JsonRecord } from "../acp/acp.types.ts";
import { recordField, stringField } from "../acp/acp-json.policy.ts";
import { compared, linesOf } from "./_desktop-comparison.ts";
import type { DesktopRoute } from "./_desktop-routes.ts";

/*
 * What Desktop is shown by the `desktop` translator beside what the bridge shows it, for the same `agy` doing the same
 * things. `-` is a line only the bridge shows and `+` one only the translator does, in the order Desktop would see
 * them. Those lists are what the translator still lacks before Desktop can move to it: a gap that closes takes its
 * line out of a list here, and a new one fails. What `agy` is told has no list, since it must be the same on both.
 */

const FIRST = "5eed0000-0000-4000-8000-0000000000a1";
const SECOND = "5eed0000-0000-4000-8000-0000000000b2";
const PERMISSION = 41;
const INTERNAL_ERROR = -32_603;

/** No fact says what one message cost, or why the model ended it. */
const NO_USAGE = "-message.stop_reason -message.stop_sequence -message.usage";
/** Nor what a turn cost by kind of token and model. */
const NO_TOTALS = "-usage -modelUsage -permission_denials +seatd_usage_tokens";

function message(uuid: string, content: string): JsonRecord {
  return { type: "user", uuid, message: { role: "user", content } };
}

async function ended(route: DesktopRoute): Promise<void> {
  await waitUntil(() => results(route.scene).length === 1, "the turn ended");
  await waitUntil(() => linesOf(route).some((line) => line === "state idle"), "Desktop was told so");
  await route.settled();
}

async function started(route: DesktopRoute, text: string): Promise<void> {
  await route.say(message(FIRST, text));
  await waitUntil(() => route.scene.prompts.length === 1, "agy has the message");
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
  expect(fields).toEqual([
    `echo ${FIRST}: +parent_tool_use_id`,
    `call call-1 Read: ${NO_USAGE}`,
    `text "There are two files.": ${NO_USAGE}`,
    `ended ${FIRST} success: ~result ${NO_TOTALS}`,
  ]);
  // No fact carries what the model says or thinks before its turn ends.
  expect(gaps).toEqual([
    "- live Which folder?",
    "- thinking_tokens",
    '- live Let me look.<Read>{"file_path":"List files"}',
    '- thinking "Which folder?"',
    '- text "Let me look."',
    "- live There are two files.",
  ]);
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
  expect(fields).toEqual([
    `echo ${FIRST}: +parent_tool_use_id`,
    `card Edit {"file_path":"notes.md","old_string":"","new_string":""}: -title -display_name`,
    `call call-2 Edit: ${NO_USAGE}`,
    `ended ${FIRST} success: ${NO_TOTALS}`,
  ]);
  expect(gaps).toEqual(['- live <Edit>{"file_path":"notes.md","old_string":"","new_string":""}']);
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
  expect(fields).toEqual([`echo ${FIRST}: +parent_tool_use_id`]);
  // The adapter reports a cancelled turn as `failed`, so the translator cannot tell that it was stopped.
  expect(gaps).toEqual([
    "- live Working",
    '- text "Working"',
    `- ended ${FIRST} error_during_execution`,
    `+ ended ${FIRST} success`,
  ]);
});

test("a turn agy fails", async () => {
  const { gaps, fields, told } = await compared(async (route) => {
    await started(route, "Go");
    route.scene.prompts[0]?.resolve({ kind: "refused", code: INTERNAL_ERROR, message: "the model is down" });
    await ended(route);
  });
  expect(told.translator).toEqual(told.bridge);
  expect(fields).toEqual([`echo ${FIRST}: +parent_tool_use_id`, `ended ${FIRST} success: ${NO_TOTALS}`]);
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
    await waitUntil(() => linesOf(route).includes(`echo ${SECOND}`), "Desktop's second message was taken");
    await Bun.sleep(1);
    route.scene.prompts.at(-1)?.resolve(END_TURN);
    await ended(route);
  });
  expect(told.translator).toEqual(told.bridge);
  expect(fields).toEqual([
    `echo ${FIRST}: +parent_tool_use_id`,
    `text "Working": ${NO_USAGE}`,
    `ended ${FIRST} success: ~result ${NO_TOTALS}`,
  ]);
  // What the model said before the second message is only known at the end, so it comes after that message.
  expect(gaps).toEqual(["- live Working", `+ echo ${SECOND}`, `- echo ${SECOND}`]);
});

test("what Desktop asks the session", async () => {
  const { gaps, fields, told } = await compared(async (route) => {
    const asked: readonly JsonRecord[] = [
      { subtype: "get_settings" },
      { subtype: "get_context_usage" },
      { subtype: "get_usage" },
      { subtype: "mcp_status" },
      { subtype: "stop_task", ...Object.fromEntries([["task_id", "none"]]) },
      { subtype: "future_thing" },
    ];
    for (const request of asked) {
      const id = stringField(request, "subtype") ?? "";
      await route.say(controlLine(id, request));
      await waitUntil(
        () => linesOf(route).some((line) => line.endsWith(` for ${id}`)),
        `the answer to ${id}`,
      );
    }
  });
  expect(told.translator).toEqual(told.bridge);
  expect(fields).toEqual([
    "success for get_context_usage: ~response.response.categories ~response.response.maxTokens ~response.response.rawMaxTokens",
    "error for stop_task: ~response.error",
    "error for future_thing: ~response.error",
  ]);
  // No fact carries the MCP servers the program runs with.
  expect(gaps).toEqual(["- success for mcp_status", "+ error for mcp_status"]);
});
