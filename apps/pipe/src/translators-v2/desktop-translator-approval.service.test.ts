import { expect, test } from "bun:test";
import { ELICITATION_PARAMS } from "../acp/_acp-agent-surface-rows.ts";
import { controlLine, findControlReply } from "../acp/_acp-fake.ts";
import { askPermission, closeScene, END_TURN, results } from "../acp/_acp-interaction-scene.ts";
import { waitUntil } from "../acp/_acp-wait.ts";
import type { JsonRecord } from "../acp/acp.types.ts";
import { recordField, stringField, wireObject } from "../acp/acp-json.policy.ts";
import { compared, linesOf } from "./_desktop-comparison.ts";
import { bridgeRoute, type DesktopRoute, translatorRoute } from "./_desktop-routes.ts";
import { ended, message, SECOND } from "./_desktop-scenario.ts";

/*
 * What an answer to an approval card lets `agy` do, on both ways Desktop can reach it. The card's answer is Desktop's
 * own line, and what `agy` is told is read from the reply it was sent, so the two routes are held to one rule: only
 * the exact call the card showed may run.
 */

const MESSAGE = "5eed0000-0000-4000-8000-0000000000a1";
const ASKED = 41;
const ROUTES = [
  { route: "the bridge", open: bridgeRoute },
  { route: "the translator", open: translatorRoute },
] as const;

/** Desktop's own name for the call its answer is about. */
function forCall(id: string): JsonRecord {
  return Object.fromEntries([["toolUseID", id]]);
}

interface Shown {
  readonly input: JsonRecord;
  readonly toolUseId: string;
}

interface Answer {
  readonly says: string;
  readonly expected: "allow" | "reject";
  answer(card: Shown): JsonRecord;
}

function allowed(more: JsonRecord = {}): JsonRecord {
  return { subtype: "success", response: { behavior: "allow", ...more } };
}

/** Desktop's answers to a card, and what `agy` may take each for. */
const ANSWERS: readonly Answer[] = [
  {
    says: "allowed as shown",
    expected: "allow",
    answer: ({ input }: Shown): JsonRecord => allowed({ updatedInput: input }),
  },
  {
    says: "allowed with the input's keys in another order",
    expected: "allow",
    answer: ({ input }: Shown): JsonRecord =>
      allowed({ updatedInput: Object.fromEntries(Object.entries(input).toReversed()) }),
  },
  {
    says: "allowed without repeating the input",
    expected: "allow",
    answer: ({ toolUseId }: Shown): JsonRecord => allowed(forCall(toolUseId)),
  },
  {
    says: "allowed with one argument edited",
    expected: "reject",
    answer: ({ input }: Shown): JsonRecord =>
      allowed({ updatedInput: { ...input, ...Object.fromEntries([["file_path", "x.md"]]) } }),
  },
  {
    says: "allowed for another call",
    expected: "reject",
    answer: ({ input }: Shown): JsonRecord => allowed({ updatedInput: input, ...forCall("another-call") }),
  },
  {
    says: "denied",
    expected: "reject",
    answer: (): JsonRecord => ({
      subtype: "success",
      response: { behavior: "deny", message: "Not this one" },
    }),
  },
  {
    says: "neither allowed nor denied",
    expected: "reject",
    answer: (): JsonRecord => ({ subtype: "success", response: {} }),
  },
  {
    says: "not put to the person, as Desktop had an error",
    expected: "reject",
    answer: (): JsonRecord => ({ subtype: "error", error: "no window", response: { behavior: "allow" } }),
  },
];

async function cardOn(route: DesktopRoute): Promise<{ readonly requestId: string; readonly shown: Shown }> {
  const [agy] = route.scene.agys;
  await route.say({ type: "user", uuid: MESSAGE, message: { role: "user", content: "Write it" } });
  await waitUntil(() => route.scene.prompts.length === 1, "agy has the message");
  askPermission(agy, ASKED, "call-2");
  await waitUntil(() => route.shown.some((line) => line.type === "control_request"), "the card");
  const card = route.shown.find((line) => line.type === "control_request") ?? {};
  const request = recordField(card, "request") ?? {};
  return {
    requestId: stringField(card, "request_id") ?? "",
    shown: {
      input: recordField(request, "input") ?? {},
      toolUseId: stringField(request, "tool_use_id") ?? "",
    },
  };
}

test("a later image can be withdrawn without closing the running turn's approval or answering the message twice", async () => {
  const { gaps, fields, told } = await compared(async (route) => {
    const { requestId } = await cardOn(route);
    const image = { type: "image", source: { type: "base64", data: "AQID" } };
    await route.say({
      ...message(SECOND, ""),
      priority: "later",
      message: { role: "user", content: [image] },
    });
    await waitUntil(() => linesOf(route).includes(`queued ${SECOND}`), "the later message is queued");
    await route.say(
      controlLine(
        "take-back",
        wireObject([
          ["subtype", "cancel_async_message"],
          ["message_uuid", SECOND],
        ]),
      ),
    );
    await waitUntil(() => findControlReply(route.shown, "take-back") !== undefined, "the withdrawal");
    expect(findControlReply(route.shown, "take-back")).toMatchObject({
      response: { response: { cancelled: true } },
    });
    const response = { ...wireObject([["request_id", requestId]]), ...allowed() };
    await route.say({ type: "control_response", response });
    await waitUntil(
      () => route.scene.agys[0]?.replies.some((reply) => reply.id === ASKED) === true,
      "the card",
    );
    route.scene.prompts[0]?.resolve(END_TURN);
    await ended(route);
  });
  expect(told.translator).toEqual(told.bridge);
  expect(fields).toEqual([]);
  expect(gaps).toEqual([]);
});

test("a card required by a rule is still displayed as a rule, not an optional policy prompt", async () => {
  const { fields, gaps } = await compared(async (route) => {
    const settings = { permissions: { ask: ["Write", "Edit"] } };
    await route.say(controlLine("scope", { subtype: "apply_flag_settings", settings }));
    await waitUntil(() => findControlReply(route.shown, "scope") !== undefined, "the rule took effect");
    const { requestId } = await cardOn(route);
    const card = recordField(
      route.shown.find((line) => line.request_id === requestId),
      "request",
    );
    expect(card?.decision_reason_type).toBe("rule");
    expect(card?.server_policy_ask_only).toBe(false);
    const response = { ...wireObject([["request_id", requestId]]), ...allowed() };
    await route.say({ type: "control_response", response });
    await waitUntil(
      () => route.scene.agys[0]?.replies.some((reply) => reply.id === ASKED) === true,
      "answer",
    );
    route.scene.prompts[0]?.resolve(END_TURN);
    await ended(route);
  });
  expect(fields).toEqual([]);
  expect(gaps).toEqual([]);
});

test("a mixed permissions write is refused whole and an intervening deny beats the open card", async () => {
  const route = await translatorRoute();
  try {
    const { requestId, shown } = await cardOn(route);
    const write = async (id: string, settings: JsonRecord): Promise<JsonRecord | undefined> => {
      await route.say(controlLine(id, { subtype: "apply_flag_settings", settings }));
      await waitUntil(() => findControlReply(route.shown, id) !== undefined, id);
      return recordField(findControlReply(route.shown, id), "response");
    };
    const permissions = { deny: ["Edit", "Write"] };
    const mixed = await write("mixed", { effortLevel: "high", permissions });
    expect(mixed?.error_code).toBe("unsupported_request");
    expect((await write("deny", { permissions }))?.subtype).toBe("success");
    await route.say({
      type: "control_response",
      response: { ...allowed({ updatedInput: shown.input }), ...wireObject([["request_id", requestId]]) },
    });
    const told = (): JsonRecord | undefined =>
      route.scene.agys[0]?.replies.find((reply) => reply.id === ASKED);
    await waitUntil(() => told() !== undefined, "agy received the decision");
    expect(told()?.result).toEqual({ outcome: { outcome: "selected", optionId: "reject" } });
  } finally {
    await closeScene(route.scene);
  }
});

for (const { route: name, open } of ROUTES) {
  for (const behavior of ["allow", "deny", "mismatched", "error"]) {
    test(`over ${name}, a ${behavior} question answer with choices only applies to its own question`, async () => {
      const route = await open();
      const [agy] = route.scene.agys;
      try {
        await route.say({ type: "user", uuid: MESSAGE, message: { role: "user", content: "Which way?" } });
        await waitUntil(() => route.scene.prompts.length === 1, "agy has the message");
        agy?.emit({ jsonrpc: "2.0", id: ASKED, method: "elicitation/create", params: ELICITATION_PARAMS });
        await waitUntil(() => route.shown.some((line) => line.type === "control_request"), "the question");
        const card = route.shown.find((line) => line.type === "control_request");
        const answers = wireObject([["Which way?", "Left"]]);
        const body = {
          behavior: "allow",
          updatedInput: { answers },
          ...(behavior === "mismatched" && forCall("another-call")),
          ...(behavior === "deny" && { behavior: "deny" }),
        };
        const response = {
          ...wireObject([["request_id", card?.request_id]]),
          subtype: "success",
          response: body,
          ...(behavior === "error" && { subtype: "error" }),
        };
        await route.say({ type: "control_response", response });
        await waitUntil(() => agy?.replies.some((entry) => entry.id === ASKED) === true, "agy was answered");
        const reply = agy?.replies.find((entry) => entry.id === ASKED);
        expect(recordField(reply, "result")?.action === "accept").toBe(behavior === "allow");
      } finally {
        await closeScene(route.scene);
      }
    });
  }
  for (const { says, expected, answer } of ANSWERS) {
    test(`over ${name}, a card ${says} tells agy to ${expected}`, async () => {
      const route = await open();
      const { requestId, shown } = await cardOn(route);
      const response = { ...answer(shown), ...Object.fromEntries([["request_id", requestId]]) };
      await route.say({ type: "control_response", response });
      const told = (): readonly JsonRecord[] =>
        route.scene.agys[0]?.replies.filter((reply) => reply.id === ASKED) ?? [];
      await waitUntil(() => told().length > 0, "agy was answered");
      expect(told().map((reply) => reply.result)).toEqual([
        { outcome: { outcome: "selected", optionId: expected } },
      ]);
      route.scene.prompts[0]?.resolve(END_TURN);
      await waitUntil(() => results(route.scene).length === 1, "the turn ended");
      await closeScene(route.scene);
    });
  }
}
