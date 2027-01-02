import { expect, test } from "bun:test";
import { controlLine, findControlReply } from "../acp/_acp-fake.ts";
import {
  askPermission,
  assistantTexts,
  barrier,
  closeScene,
  control,
  END_TURN,
  facts,
  frames,
  interactionScene,
  results,
  say,
  send,
  update,
} from "../acp/_acp-interaction-scene.ts";
import { waitUntil } from "../acp/_acp-wait.ts";
import type { JsonRecord } from "../acp/acp.types.ts";
import { recordField, stringField } from "../acp/acp-json.policy.ts";
import { IDENTIFY_INPUT } from "../translator-admission.policy.ts";
import { TRANSLATOR_DRAIN } from "../translator-drain.policy.ts";

import { runAgyDesktop } from "./pipe-agy-desktop.service.ts";

const MESSAGE = "5eed0000-0000-4000-8000-0000000000a1";
/** The call `agy` asks about, by its own id. */
const ASK = "call-1";

test("a message named like a Stop cannot consume the interrupt for its turn", async () => {
  const scene = await interactionScene({ protocol: runAgyDesktop });
  const [agy] = scene.agys;
  try {
    send(scene, "interrupt:1:2");
    await waitUntil(() => scene.prompts.length === 1, "the named input reached the agent");
    await control(scene, "stop-1", { subtype: "interrupt" });
    await control(scene, "after", { subtype: "get_settings" });
    expect(agy?.calls.some((call) => call.method === "stop")).toBe(true);
    expect(findControlReply(frames(scene), "stop-1")?.response).toMatchObject({ subtype: "success" });
  } finally {
    await closeScene(scene);
  }
});

test("a launcher identity applies only to the next physical line and follows an anonymous message to its result", async () => {
  const scene = await interactionScene({ protocol: runAgyDesktop });
  try {
    scene.stdin.push({ type: IDENTIFY_INPUT, id: "unused" });
    await control(scene, "status", { subtype: "mcp_status" });
    scene.stdin.push({ type: IDENTIFY_INPUT, id: "claimed" });
    scene.stdin.push({ type: "user", message: { role: "user", content: "Which id?" } });
    await waitUntil(() => scene.prompts.length === 1, "the anonymous input was delivered");
    const receipt = findControlReply(frames(scene), "claimed");
    const uuid = stringField(recordField(recordField(receipt, "response"), "response"), "uuid");
    expect(uuid).toBeString();
    expect(findControlReply(frames(scene), "unused")).toBeUndefined();
    expect(facts(scene).find((fact) => fact.kind === "input")).toMatchObject({
      status: "admitted",
      input: uuid,
      isAnonymous: true,
    });
    scene.prompts[0]?.resolve(END_TURN);
    await waitUntil(() => results(scene).length === 1, "the anonymous turn ended");
    expect(results(scene)).toEqual([`${uuid} false ""`]);
    expect(
      frames(scene)
        .filter((line) => line.isReplay === true)
        .map((line) => line.uuid),
    ).toEqual([uuid]);
  } finally {
    await closeScene(scene);
  }
});

test("the real AGY client gets one reply, session data and a replacement receipt after the turn", async () => {
  const scene = await interactionScene({ protocol: runAgyDesktop });
  try {
    await control(scene, "status", { subtype: "mcp_status" });
    expect(findControlReply(frames(scene), "status")).toMatchObject({
      response: { subtype: "success", response: { mcpServers: expect.any(Array) } },
    });
    send(scene, MESSAGE);
    await waitUntil(() => scene.prompts.length === 1, "the message was delivered");
    scene.stdin.push(controlLine("drain", { subtype: TRANSLATOR_DRAIN }));
    await control(scene, "settings", { subtype: "get_settings" });
    expect(findControlReply(frames(scene), "drain")).toBeUndefined();
    say(scene.agys[0], "All done");
    scene.prompts[0]?.resolve(END_TURN);
    await waitUntil(() => findControlReply(frames(scene), "drain") !== undefined, "the program drained");
    expect(findControlReply(frames(scene), "drain")).toMatchObject({
      response: { subtype: "success", response: { drained: true } },
    });
  } finally {
    await closeScene(scene);
  }
  expect(assistantTexts(scene)).toEqual(["All done"]);
  expect(results(scene)).toEqual([`${MESSAGE} false ""`]);
});

test("the live adapter settles the displayed permission once, including across a repeated answer", async () => {
  const scene = await interactionScene({ protocol: runAgyDesktop });
  const [agy] = scene.agys;
  const question = (): JsonRecord | undefined =>
    frames(scene).find((line) => recordField(line, "request")?.subtype === "can_use_tool");
  try {
    send(scene, MESSAGE);
    await waitUntil(() => scene.prompts.length === 1, "the agent started");
    askPermission(agy, ASK);
    await waitUntil(() => question() !== undefined, "the permission was displayed");
    const card = question();
    const request = recordField(card, "request");
    const answer = {
      type: "control_response",
      response: Object.fromEntries([
        ["subtype", "success"],
        ["request_id", stringField(card, "request_id")],
        [
          "response",
          {
            behavior: "allow",
            updatedInput: request?.input,
            ...Object.fromEntries([["toolUseID", request?.tool_use_id]]),
          },
        ],
      ]),
    };
    scene.stdin.push(answer);
    scene.stdin.push(answer);
    await waitUntil(
      () => agy?.replies.some((reply) => reply.id === ASK) === true,
      "the agent got the answer",
    );
    scene.prompts[0]?.resolve(END_TURN);
  } finally {
    await closeScene(scene);
  }
  expect(agy?.replies.filter((reply) => reply.id === ASK)).toEqual([{ id: ASK, decision: "allow" }]);
  expect(results(scene)).toHaveLength(1);
});

test("a foreground command has one row before it can become a background task", async () => {
  const scene = await interactionScene({ protocol: runAgyDesktop });
  const [agy] = scene.agys;
  try {
    send(scene, MESSAGE);
    await waitUntil(() => scene.prompts.length === 1, "the agent started");
    update(agy, {
      sessionUpdate: "tool_call",
      toolCallId: "call-1",
      name: "run_command",
      title: "List files",
      kind: "execute",
      status: "in_progress",
      rawInput: Object.fromEntries([["CommandLine", "ls"]]),
    });
    await barrier(agy);
    await control(scene, "row-barrier", { subtype: "get_settings" });
    const rows = frames(scene).filter((line) => line.subtype === "task_started");
    expect(rows.map((row) => row.tool_use_id)).toEqual(["call-1"]);
    update(agy, { sessionUpdate: "tool_call_update", toolCallId: "call-1", status: "completed" });
    scene.prompts[0]?.resolve(END_TURN);
    await waitUntil(() => results(scene).length === 1, "the turn ended");
    const ends = frames(scene).filter((line) => line.subtype === "task_notification");
    expect(ends.map((row) => row.task_id)).toEqual(rows.map((row) => row.task_id));
  } finally {
    await closeScene(scene);
  }
});
