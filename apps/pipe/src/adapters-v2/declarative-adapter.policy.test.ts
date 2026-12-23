import { expect, test } from "bun:test";
import { compileProfile } from "./declarative-adapter.policy.ts";
import { declarativeAdapter } from "./declarative-adapter.service.ts";
import { adapterContract, observe } from "./pipe-adapter.contract.ts";

const runner = {
  framing: "line",
  catalog: {
    adapter: "tests",
    revision: "1",
    interfaces: ["progress@1"],
    facts: { progress: { type: "object" } },
    actions: { run: { type: "object" } },
    evidenceKinds: ["process"],
  },
  rules: ["pass", "fail"].map((metric) => ({
    name: "progress",
    regex: `^(\\d+) ${metric}`,
    payload: { metric, value: "{number:1}" },
    evidence: "process",
  })),
  templates: { run: { args: ["{suite}"] } },
};
adapterContract("declarative", {
  open: () => declarativeAdapter(runner),
  action: { generation: 1, id: "a", actor: "owner", name: "run", payload: { suite: " x\ny " } },
  input: '{"args":[" x\\ny "]}\n',
  output: "12 pass\n2 fail\n",
  names: ["progress", "progress"],
});
test("a partial line survives a chunk boundary but cannot cross a replacement", async () => {
  const adapter = declarativeAdapter(runner);
  await adapter.driver.initialize(1);
  expect(await observe(adapter, "12 pa")).toEqual([]);
  expect((await observe(adapter, "ss\r\n2 fail\n33")).map((f) => f.payload)).toEqual([
    { metric: "pass", value: 12 },
    { metric: "fail", value: 2 },
  ]);
  await adapter.driver.replace(2);
  expect(await adapter.observers[0]?.observe({ generation: 2, chunk: " pass\n" })).toEqual([]);
});
test("JSON fields select records and whole placeholders preserve types without source evaluation", () => {
  const profile = compileProfile({
    ...runner,
    framing: "jsonl",
    rules: [
      {
        name: "progress",
        match: { "job.state": "done" },
        payload: { metric: "step", value: "{job.count}" },
        evidence: "process",
      },
    ],
  });
  expect(profile.match('{"job":{"state":"done","count":7}}')[0]?.payload).toEqual({
    metric: "step",
    value: 7,
  });
  expect(profile.match("garbage")).toEqual([]);
  expect(profile.render("run", { suite: "{other}" })).toBe(`${JSON.stringify({ args: ["{other}"] })}\n`);
  expect(() => profile.render("run", {})).toThrow("missing");
  expect(() => compileProfile({ ...runner, templates: {} })).toThrow("mismatch");
  expect(() => compileProfile({ ...runner, shouldReadStderr: "yes" })).toThrow("true or false");
  expect(() => compileProfile({ ...runner, shouldReadStderr: true })).toThrow("takes no action");
});
