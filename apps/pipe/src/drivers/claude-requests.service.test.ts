import { expect, test } from "bun:test";
import { verifyInterfaceConformance } from "@seatd/protocol/pipe-conformance";
import type { AdapterFact } from "@seatd/protocol/pipe-interfaces.types";
import { claudeStreamAdapter, claudeWire } from "./claude-stream-adapter.service.ts";
import { observe } from "./pipe-adapter.contract.ts";

/* How long what Claude Code asks stays open, as a managed pipe and the fleet's counts read it. */

const INPUT = { generation: 1, id: "x", actor: "owner", name: "input", payload: { text: "hi" } };
const ECHO = '{"type":"user","uuid":"x","isReplay":true}\n';
const ASK =
  '{"type":"control_request","request_id":"q","request":{"subtype":"can_use_tool","tool_name":"Read","input":{"path":"a"},"tool_use_id":"tool"}}\n';
const RESULT = '{"type":"result","subtype":"success","result":""}\n';

test("what a subagent asks waits past the turn's result, which ends what the turn asked", async () => {
  const adapter = claudeStreamAdapter("owner");
  await adapter.driver.initialize(1);
  const sent = await adapter.driver.act(INPUT);
  const agents = ASK.replace('"q"', '"agents"').replace('"tool_use_id"', '"agent_id":"a1","tool_use_id"');
  const opened = await observe(adapter, ECHO + ASK + agents);
  const prompts = opened.filter((fact) => fact.name === "promptOpened");
  expect(prompts.map((fact) => fact.payload.agent)).toEqual([undefined, "a1"]);
  const ended = await observe(adapter, RESULT);
  const settled = ended.filter((fact) => fact.name === "promptSettled").map((fact) => fact.payload);
  expect(settled).toMatchObject([{ native: "q", outcome: "withdrawn" }]);

  const card = opened.find((fact) => fact.payload.native === "agents")?.payload;
  const payload = { native: "agents", call: "tool", prompt: card?.prompt, decision: "allow" };
  const answer = await adapter.driver.act({ ...INPUT, id: "late", name: "permission", payload });
  expect(answer.outcome).toBe("accepted");
  expect(
    verifyInterfaceConformance(
      [...sent.facts, ...opened, ...ended, ...answer.facts],
      ["conversation@1", "prompt@1"],
    ),
  ).toMatchObject({ ok: true });
});

test("a question can be declined, by whoever drives the program and at Desktop, and nobody then answered it", async () => {
  const form =
    '{"type":"control_request","request_id":"q","request":{"subtype":"elicitation","mcp_server_name":"docs","message":"Which space?","mode":"form","requested_schema":{"type":"object","properties":{"space":{"type":"string"}}}}}\n';
  for (const [asked, call, reply] of [
    [form, "q", { action: "decline" }],
    [ASK.replace('"Read"', '"AskUserQuestion"'), "tool", { behavior: "deny" }],
  ] as const) {
    const opened = async (): Promise<{
      readonly wire: ReturnType<typeof claudeWire>;
      readonly prompt: unknown;
      settles(facts: readonly AdapterFact[]): Promise<void>;
    }> => {
      const wire = claudeWire("owner", new Set());
      await wire.adapter.driver.initialize(1);
      const sent = await wire.adapter.driver.act(INPUT);
      const before = [...sent.facts, ...(await observe(wire.adapter, ECHO + asked))];
      return {
        wire,
        prompt: before.find((fact) => fact.name === "promptOpened")?.payload.prompt,
        settles: async (facts: readonly AdapterFact[]): Promise<void> => {
          expect(facts).toMatchObject([{ name: "promptSettled", payload: { outcome: "withdrawn" } }]);
          const all = [...before, ...facts, ...(await observe(wire.adapter, RESULT))];
          expect(verifyInterfaceConformance(all, ["conversation@1", "prompt@1"])).toMatchObject({ ok: true });
        },
      };
    };
    for (const given of [{ decision: "deny" }, { decision: "deny", answers: {} }]) {
      const { wire, prompt, settles } = await opened();
      const payload = { native: "q", call, prompt, ...given };
      const answer = await wire.adapter.driver.act({ ...INPUT, id: "decline", name: "question", payload });
      expect(answer.outcome).toBe("accepted");
      expect(JSON.parse(answer.input[0] ?? "").response.response).toMatchObject(reply);
      await settles(answer.facts);
    }
    const { wire, settles } = await opened();
    const response = Object.fromEntries([
      ["subtype", "success"],
      ["request_id", "q"],
      ["response", reply],
    ]);
    await settles(wire.reserve(response)?.(true) ?? []);
  }
});
