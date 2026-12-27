import { expect, test } from "bun:test";
import { claudeStreamAdapter } from "./claude-stream-adapter.service.ts";
import { observe } from "./pipe-adapter.contract.ts";

/* A setting asked of a program that speaks Claude Code's stream is what that program says it is. */

const action = { generation: 1, actor: "owner" };

test("a model, effort or mode is asked of the program and settled by its own answer to that request", async () => {
  const adapter = claudeStreamAdapter("owner");
  await adapter.driver.initialize(1);
  const answer = (id: string, fields: Readonly<Record<string, unknown>>): string => {
    const response = { ...Object.fromEntries([["request_id", id]]), ...fields };
    return `${JSON.stringify({ type: "control_response", response })}\n`;
  };
  for (const [name, payload, request, told] of [
    ["set_model", { value: "m-2" }, { subtype: "set_model", model: "m-2" }, { model: "m-2" }],
    [
      "set_effort",
      { effort: "high" },
      { subtype: "apply_flag_settings", settings: { effortLevel: "high" } },
      { effort: "high" },
    ],
    ["set_mode", { value: "plan" }, { subtype: "set_permission_mode", mode: "plan" }, { mode: "plan" }],
  ] as const) {
    const sent = await adapter.driver.act({ ...action, id: name, name, payload });
    expect(sent.outcome, name).toBe("accepted");
    expect(
      sent.input.map((line): unknown => JSON.parse(line)),
      name,
    ).toEqual([{ type: "control_request", ...Object.fromEntries([["request_id", name]]), request }]);
    expect(await observe(adapter, answer("another", { subtype: "success" })), name).toEqual([]);
    const facts = await observe(adapter, answer(name, { subtype: "success" }));
    expect(
      facts.map((fact) => [fact.name, fact.payload]),
      name,
    ).toEqual([
      ["settings", { from: "session", ...told }],
      ["session", { status: "ready", action: name }],
    ]);
  }

  await adapter.driver.act({ ...action, id: "no", name: "set_mode", payload: { value: "auto" } });
  const words = "auto mode is not available";
  const refused = await observe(adapter, answer("no", { subtype: "error", error: words }));
  expect(refused.map(({ payload }) => payload)).toEqual([{ status: "failed", action: "no", detail: words }]);

  await adapter.driver.act({ ...action, id: "late", name: "set_model", payload: { value: "m-3" } });
  const lost = await adapter.driver.replace(2);
  expect(lost.facts.map(({ payload }) => payload)).toEqual([
    { status: "failed", action: "late", detail: "the program ended before it answered" },
  ]);
  const unnamed = await adapter.driver.act({
    ...action,
    generation: 2,
    id: "e",
    name: "set_model",
    payload: {},
  });
  expect(unnamed).toMatchObject({ outcome: "refused", reason: "no model was named", input: [] });
});
