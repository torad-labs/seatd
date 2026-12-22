import { expect, test } from "bun:test";
import { askPermission, closeScene, END_TURN, results } from "../acp/_acp-interaction-scene.ts";
import { waitUntil } from "../acp/_acp-wait.ts";
import type { JsonRecord } from "../acp/acp.types.ts";
import { recordField, stringField } from "../acp/acp-json.policy.ts";
import { bridgeRoute, type DesktopRoute, translatorRoute } from "./_desktop-routes.ts";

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

for (const { route: name, open } of ROUTES) {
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
