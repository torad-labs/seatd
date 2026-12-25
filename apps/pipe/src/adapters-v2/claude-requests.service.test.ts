import { expect, test } from "bun:test";
import { verifyInterfaceConformance } from "@seatd/protocol/pipe-conformance";
import { claudeStreamAdapter } from "./claude-stream-adapter.service.ts";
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
