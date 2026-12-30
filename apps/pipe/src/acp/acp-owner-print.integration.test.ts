import { afterAll, expect, test } from "bun:test";
import { fixture } from "../adapters/host-files/_native-fixture.ts";
import { askSession } from "../adapters/host-files/agy-hook-socket.adapter.ts";
import { wireNames } from "../stream/operation-keys.policy.ts";
import { user } from "../translators/_desktop-cases.ts";
import { a, b, c, session } from "../translators/_desktop-samples.ts";
import { messagesGivenIn } from "./_acp-fake-agy-control.adapter.ts";
import { endOwned } from "./_acp-owned-processes.ts";
import { type OwnerCli, withCli } from "./_owner-cli.adapter.ts";
import { arrayField, isJsonRecord, recordField, stringField } from "./acp-json.policy.ts";
import type { JsonRecord } from "./acp-json.types.ts";

afterAll(endOwned);

function witness(home: string): string {
  const directories = fixture.readdirSync(home).filter((name) => name.startsWith("seatd-pipe-launches-"));
  if (directories.length !== 1) {
    throw new Error("Expected one launch witness");
  }
  return fixture.join(home, String(directories[0]));
}

function result(s: OwnerCli, id: string): JsonRecord | undefined {
  return s.frames.find((frame) => frame.type === "result" && frame[wireNames.userMessageUuid] === id);
}

async function heard(s: OwnerCli, text: string): Promise<void> {
  await s.wait(
    async () => (await messagesGivenIn(s.home)).some((message) => message.text === text),
    `the fake AGY received ${text}`,
  );
}

async function finish(s: OwnerCli): Promise<void> {
  const owner = await s.program();
  await owner.cue({ cue: "say", text: "reply A" });
  await owner.cue({ cue: "endTurn" });
  await s.wait(() => result(s, a) !== undefined, "A result on the Desktop wire");
  const messages = arrayField(await owner.cue({ cue: "state" }), "messages").filter(isJsonRecord);
  if (
    result(s, a)?.[wireNames.isError] !== false ||
    !messages.some((m) => m.text === "A" && m.isOpen === false) ||
    messages.some((m) => m.isOpen === true)
  ) {
    throw new Error("Expected A to finish successfully with every provider input closed");
  }
}

for (const order of ["completed A", "A result delayed after Stop", "A and B ended together"]) {
  test(`[ELI-09] direct print accepts a fresh C after ${order}`, () =>
    withCli("direct", {}, async (s) => {
      await s.send(user(a, "A"));
      await heard(s, "A");
      const expected = ["A"];
      if (order === "A and B ended together") {
        await s.send(user(b, "B", "next"));
        await heard(s, "B");
        expected.push("B");
      }
      if (order === "A result delayed after Stop") {
        const answer = await askSession(witness(s.home), {
          conversationId: session,
          hookEventName: "Stop",
          fullyIdle: true,
          terminationReason: "NO_TOOL_CALL",
          lastUserInput: "A",
        });
        if (answer.decision !== "" || Object.keys(answer).length !== 1 || result(s, a) !== undefined) {
          throw new Error("Expected a natural Stop before A's delayed result");
        }
      } else {
        await finish(s);
      }
      await s.send(user(c, "C", "now"));
      await s.wait(
        async () =>
          result(s, c) !== undefined ||
          (await messagesGivenIn(s.home)).some((message) => message.text === "C"),
        "fresh C reaches AGY or returns a local error",
      );
      expect({
        received: (await messagesGivenIn(s.home)).map((message) => message.text),
        error: result(s, c)?.result,
      }).toEqual({ received: [...expected, "C"], error: undefined });
      await (await s.program()).cue({ cue: "endTurn" });
    }));
}

function callbackId(callback: JsonRecord | undefined): string {
  const id = stringField(callback, "request_id");
  if (id === undefined) {
    throw new Error("Missing Desktop hook callback ID");
  }
  return id;
}

function review(s: OwnerCli, text: string): JsonRecord | undefined {
  return s.frames.find((frame) => {
    const request = recordField(frame, "request");
    return request?.subtype === "hook_callback" && recordField(request, "input")?.prompt === text;
  });
}
const registration = {
  agentSdkVersion: "0.3.358",
  appendSystemPrompt: "",
  systemPromptSnapshot: true,
  hooks: { [wireNames.userPromptSubmit]: [{ hookCallbackIds: ["review"] }] },
  sdkMcpServers: [],
};

test("[ELI-09] direct print cannot inject B into a live hook before Desktop's prompt decision", () =>
  withCli("direct", registration, async (s) => {
    await s.send(user(a, "A"));
    await s.wait(() => review(s, "A") !== undefined || result(s, a) !== undefined, "prompt A review");
    expect(review(s, "A")).toMatchObject({ request: { [wireNames.callbackId]: "review" } });
    await s.send({ type: "control_response", id: callbackId(review(s, "A")), result: {} });
    await heard(s, "A");
    const hooks = (): number => s.frames.filter((f) => f.subtype === "hook_started").length;
    const before = hooks();
    const answer = askSession(witness(s.home), {
      conversationId: session,
      hookEventName: "PreInvocation",
      stepIdx: 2,
    });
    await s.wait(() => hooks() > before, "next native invocation is open");
    await s.send(user(b, "B", "now"));
    await s.send({
      type: "control_request",
      name: "set_message_waiting",
      id: "barrier",
      payload: { waiting: false },
    });
    await s.wait(
      () => s.frames.some((f) => recordField(f, "response")?.request_id === "barrier"),
      "Desktop input after the steer",
    );
    const callback = review(s, "B");
    if (callback) {
      await s.send({ type: "control_response", id: callbackId(callback), result: { decision: "block" } });
    }
    const reply = await answer;
    expect({ review: Boolean(callback), injected: reply.injectSteps }).toEqual({
      review: true,
      injected: undefined,
    });
  }));
