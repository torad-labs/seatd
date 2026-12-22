import { afterEach, expect, test } from "bun:test";
import { controlLine } from "../acp/_acp-fake.ts";
import {
  askPermission,
  barrier,
  CANCELLED,
  callTool,
  closeScene,
  END_TURN,
  results,
  say,
  think,
} from "../acp/_acp-interaction-scene.ts";
import { waitUntil } from "../acp/_acp-wait.ts";
import type { JsonRecord, JsonValue } from "../acp/acp.types.ts";
import { arrayField, isJsonRecord, recordField, stringField } from "../acp/acp-json.policy.ts";
import { bridgeRoute, type DesktopRoute, translatorRoute } from "./_desktop-routes.ts";

/*
 * What Desktop is shown by the `desktop` translator beside what the bridge shows it, for the same `agy` doing the same
 * things. `-` is a line only the bridge shows and `+` one only the translator does, in the order Desktop would see
 * them. Those lists are what the translator still lacks before Desktop can move to it: a gap that closes takes its
 * line out of a list here, and a new one fails. What `agy` is told has no list, since it must be the same on both.
 */

const FIRST = "5eed0000-0000-4000-8000-0000000000a1";
const SECOND = "5eed0000-0000-4000-8000-0000000000b2";
const PERMISSION = 41;
/** The ids of what a barrier has `agy` ask, which no scenario does. */
const FIRST_BARRIER = 900;
const INTERNAL_ERROR = -32_603;
const NOT_READ = "notice agy's transcript has not been read in this session";
const open: DesktopRoute[] = [];

afterEach(async () => {
  await Promise.all(open.splice(0).map((route) => closeScene(route.scene)));
});

function message(uuid: string, content: string): JsonRecord {
  return { type: "user", uuid, message: { role: "user", content } };
}

function word(value: JsonValue | undefined): string {
  if (typeof value === "string") {
    return value;
  }
  return JSON.stringify(value ?? null);
}

/** One block of a message as a reader would say it. */
function blockLine(block: JsonRecord): string {
  switch (block.type) {
    case "text":
      return `text "${word(block.text)}"`;
    case "thinking":
      return `thinking "${word(block.thinking)}"`;
    case "tool_use":
      return `call ${word(block.id)} ${word(block.name)}`;
    case "tool_result":
      return `result of ${word(block.tool_use_id)} "${word(block.content)}"`;
    default:
      return word(block.type);
  }
}

function systemLine(line: JsonRecord): string {
  if (line.subtype === "session_state_changed") {
    return `state ${word(line.state)}`;
  }
  if (line.subtype === "informational") {
    return `notice ${word(line.content).split(",")[0]}`;
  }
  return word(line.subtype);
}

/** One line Desktop was shown, without the ids and counts a reader does not compare. */
function shownLines(line: JsonRecord): readonly string[] {
  switch (line.type) {
    case "system":
      return [systemLine(line)];
    case "stream_event":
      return ["live"];
    case "assistant":
    case "user":
      if (line.isReplay === true) {
        return [`echo ${word(line.uuid)}`];
      }
      return arrayField(recordField(line, "message"), "content").filter(isJsonRecord).map(blockLine);
    case "control_request": {
      const request = recordField(line, "request");
      return [`card ${word(request?.tool_name)} ${JSON.stringify(request?.input)}`];
    }
    case "control_response": {
      const response = recordField(line, "response");
      return [`${word(response?.subtype)} for ${word(response?.request_id)}`];
    }
    case "command_lifecycle":
      return [`${word(line.state)} ${word(line.command_uuid)}`];
    case "result":
      return [
        `ended ${word(line.user_message_uuid)} ${word(line.subtype)} ${word(line.stop_reason)} ` +
          `${word(line.terminal_reason)} ${JSON.stringify(line.errors ?? [])}`,
      ];
    default:
      return [word(line.type)];
  }
}

function linesOf(route: DesktopRoute): readonly string[] {
  // Live text comes in as many pieces as `agy` sent, so a run of them is one line.
  return route.shown.flatMap(shownLines).filter((line, at, all) => line !== "live" || all[at - 1] !== "live");
}

/** The two lists side by side, by their longest common lines: only what differs, in order. */
function differences(bridge: readonly string[], translator: readonly string[]): readonly string[] {
  const [first, ...rest] = bridge;
  if (first === undefined) {
    return translator.map((line) => `+ ${line}`);
  }
  const at = translator.indexOf(first);
  const without = [`- ${first}`, ...differences(rest, translator)];
  if (at === -1) {
    return without;
  }
  const withIt = [
    ...translator.slice(0, at).map((line) => `+ ${line}`),
    ...differences(rest, translator.slice(at + 1)),
  ];
  if (withIt.length <= without.length) {
    return withIt;
  }
  return without;
}

/** Everything `agy` was asked and told, but for the barriers a test puts between its lines. */
function toldAgy(route: DesktopRoute): readonly unknown[] {
  return route.scene.agys.flatMap(({ calls, replies }) => [
    ...calls.map(({ method }) => method),
    ...replies.filter(({ id }) => Number(id) < FIRST_BARRIER),
  ]);
}

async function ended(route: DesktopRoute): Promise<void> {
  await waitUntil(() => results(route.scene).length === 1, "the turn ended");
  await waitUntil(() => linesOf(route).some((line) => line === "state idle"), "Desktop was told so");
  await route.settled();
}

interface Comparison {
  /** What only one of the two shows Desktop. */
  readonly gaps: readonly string[];
  /** What each told `agy`. */
  readonly told: { readonly bridge: readonly unknown[]; readonly translator: readonly unknown[] };
}

/** The same scenario on both routes. */
async function compared(scenario: (route: DesktopRoute) => Promise<void>): Promise<Comparison> {
  const bridge = await bridgeRoute();
  const translator = await translatorRoute();
  open.push(bridge, translator);
  await scenario(bridge);
  await scenario(translator);
  const gaps = differences(linesOf(bridge), linesOf(translator)).filter((line) => line !== `- ${NOT_READ}`);
  return { gaps, told: { bridge: toldAgy(bridge), translator: toldAgy(translator) } };
}

async function started(route: DesktopRoute, text: string): Promise<void> {
  await route.say(message(FIRST, text));
  await waitUntil(() => route.scene.prompts.length === 1, "agy has the message");
}

test("a turn that thinks, speaks, calls a tool and answers", async () => {
  const { gaps, told } = await compared(async (route) => {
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
  // No fact carries what the model says or thinks before its turn ends.
  expect(gaps).toEqual([
    "- live",
    "- thinking_tokens",
    "- live",
    '- thinking "Which folder?"',
    '- text "Let me look."',
    "- live",
  ]);
});

test("a call Desktop approves as it was shown", async () => {
  const { gaps, told } = await compared(async (route) => {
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
  expect(gaps).toEqual(["- live", "- live"]);
});

test("a turn Desktop stops", async () => {
  const { gaps, told } = await compared(async (route) => {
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
  // The adapter reports a cancelled turn as `failed`, so the translator cannot tell that it was stopped.
  expect(gaps).toEqual([
    "- live",
    "- live",
    '- text "Working"',
    `- ended ${FIRST} error_during_execution cancelled aborted_streaming ["interrupted"]`,
    `+ ended ${FIRST} success null null ["Working"]`,
  ]);
});

test("a turn agy fails", async () => {
  const { gaps, told } = await compared(async (route) => {
    await started(route, "Go");
    route.scene.prompts[0]?.resolve({ kind: "refused", code: INTERNAL_ERROR, message: "the model is down" });
    await ended(route);
  });
  expect(told.translator).toEqual(told.bridge);
  expect(gaps).toEqual([]);
});

test("a second message while the first runs", async () => {
  const { gaps, told } = await compared(async (route) => {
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
  // What the model said before the second message is only known at the end, so it comes after that message.
  expect(gaps).toEqual(["- live", "- live", `+ echo ${SECOND}`, `- echo ${SECOND}`]);
});

test("what Desktop asks the session", async () => {
  const { gaps, told } = await compared(async (route) => {
    const asked: readonly JsonRecord[] = [
      { subtype: "get_settings" },
      { subtype: "get_context_usage" },
      { subtype: "get_usage" },
      { subtype: "mcp_status" },
      { subtype: "stop_task", ...Object.fromEntries([["task_id", "none"]]) },
      { subtype: "future_thing" },
    ];
    for (const request of asked) {
      const id = word(request.subtype);
      await route.say(controlLine(id, request));
      await waitUntil(
        () => linesOf(route).some((line) => line.endsWith(` for ${id}`)),
        `the answer to ${id}`,
      );
    }
  });
  expect(told.translator).toEqual(told.bridge);
  // No fact carries the MCP servers the program runs with.
  expect(gaps).toEqual(["- success for mcp_status", "+ error for mcp_status"]);
});
