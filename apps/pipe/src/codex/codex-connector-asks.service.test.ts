import { expect, test } from "bun:test";
import { controlLine } from "../acp/_acp-fake.ts";
import { waitUntil } from "../acp/_acp-wait.ts";
import { wireObject } from "../acp/acp-json.policy.ts";
import { claudeStreamAdapter } from "../adapters-v2/claude-stream-adapter.service.ts";
import { observe } from "../adapters-v2/pipe-adapter.contract.ts";
import {
  ASK_ID,
  answer,
  ask,
  askedOf,
  close,
  onlyAsk,
  setMode,
  withdrawnIn,
  working,
} from "./_codex-asks-world.ts";
import { notifyFrom, resultsOf, userLine } from "./_codex-events-world.ts";

/*
 * What a connector asks through Codex: its own questions, a sign-in link, and leave to run one of its tools. Each
 * reaches Desktop or the program that drives the seat, and the answer reaches Codex once.
 */

const FORM = {
  serverName: "docs",
  message: "Which space?",
  mode: "form",
  requestedSchema: { type: "object", properties: { space: { type: "string" } }, required: ["space"] },
};
const TOOL_APPROVAL = {
  serverName: "docs",
  message: 'Allow docs to run tool "delete_page"?',
  mode: "form",
  requestedSchema: { type: "object", properties: {} },
  _meta: Object.fromEntries([["codex_approval_kind", "mcp_tool_call"]]),
};

test("a connector's question is the person's in every mode, with their answer, refusal or silence passed on", async () => {
  for (const mode of ["default", "bypassPermissions", "plan", "dontAsk"]) {
    for (const [response, result] of [
      [
        { action: "accept", content: { space: "home" } },
        { action: "accept", content: { space: "home" } },
      ],
      [{ action: "decline" }, { action: "decline" }],
      [{ action: "cancel" }, { action: "cancel" }],
    ] as const) {
      const scene = await working(mode);
      ask(scene, "mcpServer/elicitation/request", FORM);
      const { id, request } = await onlyAsk(scene);
      expect(request).toEqual(
        wireObject([
          ["subtype", "elicitation"],
          ["mcp_server_name", "docs"],
          ["message", "Which space?"],
          ["mode", "form"],
          ["requested_schema", FORM.requestedSchema],
        ]),
      );
      answer(scene, id, response);
      answer(scene, id, { action: "accept" });
      await waitUntil(() => scene.server.replies.length > 0, "Codex answered");
      await close(scene);
      expect(scene.server.replies, mode).toEqual([{ id: ASK_ID, result }]);
    }
  }
});

test("a connector's sign-in link reaches the person with its address and id", async () => {
  const scene = await working();
  ask(scene, "mcpServer/elicitation/request", {
    serverName: "docs",
    message: "Sign in to docs",
    mode: "url",
    url: "https://docs.test/connect",
    elicitationId: "el-1",
  });
  const { id, request } = await onlyAsk(scene);
  expect(request).toMatchObject(
    wireObject([
      ["mode", "url"],
      ["url", "https://docs.test/connect"],
      ["elicitation_id", "el-1"],
    ]),
  );
  answer(scene, id, { action: "accept" });
  await waitUntil(() => scene.server.replies.length > 0, "Codex answered");
  await close(scene);
  expect(scene.server.replies).toEqual([{ id: ASK_ID, result: { action: "accept" } }]);
});

test("leave for a connector's tool call is asked like any approval: only the modes that decide approvals decide it", async () => {
  for (const [mode, result] of [
    ["bypassPermissions", { action: "accept" }],
    ["plan", { action: "decline" }],
    ["dontAsk", { action: "decline" }],
  ] as const) {
    const scene = await working(mode);
    ask(scene, "mcpServer/elicitation/request", TOOL_APPROVAL);
    await waitUntil(() => scene.server.replies.length > 0, "Codex answered");
    await close(scene);
    expect(askedOf(scene), mode).toEqual([]);
    expect(scene.server.replies, mode).toEqual([{ id: ASK_ID, result }]);
  }
  const scene = await working();
  ask(scene, "mcpServer/elicitation/request", TOOL_APPROVAL);
  const { id } = await onlyAsk(scene);
  setMode(scene.world, "dontAsk");
  await waitUntil(() => withdrawnIn(scene).length > 0, "the open approval withdrawn");
  answer(scene, id, { action: "accept" });
  await close(scene);
  expect(scene.server.replies).toEqual([{ id: ASK_ID, result: { action: "decline" } }]);
});

test("once Desktop's input has closed, only what needs the person goes without an answer", async () => {
  for (const [mode, params, result] of [
    ["bypassPermissions", TOOL_APPROVAL, { action: "accept" }],
    ["bypassPermissions", FORM, { action: "cancel" }],
    ["default", TOOL_APPROVAL, { action: "decline" }],
  ] as const) {
    const scene = await working(mode);
    scene.world.stdin.end();
    await Bun.sleep(1);
    ask(scene, "mcpServer/elicitation/request", params);
    await waitUntil(() => scene.server.replies.length > 0, "Codex answered");
    await close(scene);
    expect(askedOf(scene), mode).toEqual([]);
    expect(scene.server.replies, mode).toEqual([{ id: ASK_ID, result }]);
  }
});

test("leave for a subagent's connector call after the turn says what the call was given", async () => {
  const scene = await working();
  notifyFrom(scene.server, "turn/completed", { turn: { id: "turn-1", status: "completed" } });
  await waitUntil(() => resultsOf(scene.world).length === 1, "turn over");
  const given = Object.fromEntries([
    ...Object.entries(TOOL_APPROVAL._meta),
    [
      "tool_params_display",
      [
        { name: "page", value: "Release notes", ...Object.fromEntries([["display_name", "Page"]]) },
        { name: "options", value: { force: true }, ...Object.fromEntries([["display_name", "options"]]) },
      ],
    ],
  ]);
  const child = { threadId: "thread-child", turnId: "turn-child" };
  const step = { id: "call-1", type: "mcpToolCall", server: "docs", tool: "delete_page" };
  notifyFrom(scene.server, "item/started", { ...child, item: { ...step, status: "inProgress" } });
  ask(scene, "mcpServer/elicitation/request", { ...TOOL_APPROVAL, ...child, _meta: given });
  const { id, request } = await onlyAsk(scene);
  // The turn is over, so the call itself is drawn nowhere.
  expect(JSON.stringify(scene.world.emitted)).not.toContain("call-1");
  expect(request.message).toBe(
    'Allow docs to run tool "delete_page"?\n\nPage: Release notes\noptions: {"force":true}',
  );
  answer(scene, id, { action: "accept" });
  await waitUntil(() => scene.server.replies.length > 0, "Codex answered");
  await close(scene);
  expect(scene.server.replies).toEqual([{ id: ASK_ID, result: { action: "accept" } }]);
});

test("a mode that declines approvals leaves a question open", async () => {
  const scene = await working();
  ask(scene, "mcpServer/elicitation/request", FORM);
  const { id } = await onlyAsk(scene);
  setMode(scene.world, "plan");
  answer(scene, id, { action: "accept", content: { space: "home" } });
  await waitUntil(() => scene.server.replies.length > 0, "Codex answered");
  await close(scene);
  expect(withdrawnIn(scene)).toEqual([]);
  expect(scene.server.replies).toEqual([
    { id: ASK_ID, result: { action: "accept", content: { space: "home" } } },
  ]);
});

test("a program that drives Codex through its adapter is asked a connector's question and can answer it", async () => {
  for (const [params, name, payload, result] of [
    [FORM, "question", { answers: { space: "home" } }, { action: "accept", content: { space: "home" } }],
    [FORM, "question", { decision: "deny" }, { action: "decline" }],
    [TOOL_APPROVAL, "permission", { decision: "deny" }, { action: "decline" }],
    [TOOL_APPROVAL, "permission", { decision: "allow" }, { action: "accept" }],
  ] as const) {
    const scene = await working();
    ask(scene, "mcpServer/elicitation/request", params);
    await onlyAsk(scene);
    const adapter = claudeStreamAdapter("owner", "codex");
    await adapter.driver.initialize(1);
    const facts = await observe(
      adapter,
      scene.world.emitted.map((line) => `${JSON.stringify(line)}\n`).join(""),
    );
    const prompt = facts.find((fact) => fact.name === "promptOpened")?.payload;
    expect(prompt).toMatchObject({ kind: name, title: params.message });
    const act = {
      generation: 1,
      id: "answer",
      actor: "owner",
      name,
      payload: { native: prompt?.native, call: prompt?.call, prompt: prompt?.prompt, ...payload },
    };
    const written = await adapter.driver.act(act);
    expect(written.outcome).toBe("accepted");
    for (const line of written.input) {
      scene.world.stdin.push(JSON.parse(line));
    }
    await waitUntil(() => scene.server.replies.length > 0, "Codex answered");
    await close(scene);
    expect(scene.server.replies).toEqual([{ id: ASK_ID, result }]);
    // Answered once: the same answer again is refused.
    expect((await adapter.driver.act({ ...act, id: "again" })).outcome).toBe("refused");
  }
});

test("a subagent's question outlives the turn that started it, for Desktop and for a program, and is answered then", async () => {
  const child = { threadId: "thread-child", turnId: "turn-child" };
  const questions = [{ id: "db", header: "Database", question: "Which database?", options: null }];
  for (const [method, params, response, result] of [
    [
      "mcpServer/elicitation/request",
      FORM,
      { action: "accept", content: { space: "home" } },
      { action: "accept", content: { space: "home" } },
    ],
    [
      "item/tool/requestUserInput",
      { questions },
      { action: "accept", content: { db: "SQLite" } },
      { answers: { db: { answers: ["SQLite"] } } },
    ],
    [
      "item/permissions/requestApproval",
      { permissions: { network: { enabled: true } } },
      { behavior: "allow" },
      { permissions: { network: { enabled: true } }, scope: "turn" },
    ],
  ] as const) {
    for (const status of ["completed", "interrupted"]) {
      const scene = await working();
      ask(scene, method, { ...params, ...child });
      const { id, request } = await onlyAsk(scene);
      expect(request.agent_id, method).toBe("thread-child");
      if (status === "interrupted") {
        scene.world.stdin.push(controlLine("stop", { subtype: "interrupt" }));
      }
      notifyFrom(scene.server, "turn/completed", { turn: { id: "turn-1", status } });
      await waitUntil(() => resultsOf(scene.world).length === 1, "turn over");
      expect(withdrawnIn(scene), method).toEqual([]);
      const adapter = claudeStreamAdapter("owner", "codex");
      await adapter.driver.initialize(1);
      const facts = await observe(
        adapter,
        scene.world.emitted.map((line) => `${JSON.stringify(line)}\n`).join(""),
      );
      expect(facts.map(({ name }) => name)).toContain("promptOpened");
      expect(facts.map(({ name }) => name)).not.toContain("promptSettled");
      answer(scene, id, response);
      await waitUntil(() => scene.server.replies.length > 0, "Codex answered");
      await close(scene);
      expect(scene.server.replies, method).toEqual([{ id: ASK_ID, result }]);
    }
  }
});

test("what a connector asks between turns outlives the turn that comes meanwhile, and is answered as it was asked", async () => {
  for (const [params, response, result] of [
    [
      FORM,
      { action: "accept", content: { space: "home" } },
      { action: "accept", content: { space: "home" } },
    ],
    [TOOL_APPROVAL, { action: "accept" }, { action: "accept" }],
  ] as const) {
    const scene = await working();
    const { server, world } = scene;
    const over = { turn: { id: "turn-1", status: "completed" } };
    notifyFrom(server, "turn/completed", over);
    await waitUntil(() => resultsOf(world).length === 1, "turn over");
    ask(scene, "mcpServer/elicitation/request", { ...params, turnId: null });
    const { id } = await onlyAsk(scene);
    const turnsGiven = (): number => server.calls.filter(({ method }) => method === "turn/start").length;
    world.stdin.push(userLine("u-2", "Something else"));
    await waitUntil(() => turnsGiven() === 2, "the next turn given to Codex");
    notifyFrom(server, "turn/completed", over);
    await waitUntil(() => resultsOf(world).length === 2, "the next turn over");
    expect(withdrawnIn(scene)).toEqual([]);
    expect(server.replies).toEqual([]);
    const adapter = claudeStreamAdapter("owner", "codex");
    await adapter.driver.initialize(1);
    const lines = world.emitted.map((line) => `${JSON.stringify(line)}\n`).join("");
    const names = (await observe(adapter, lines)).map(({ name }) => name);
    expect(names).toContain("promptOpened");
    expect(names).not.toContain("promptSettled");
    answer(scene, id, response);
    await waitUntil(() => server.replies.length > 0, "Codex answered");
    world.stdin.end();
    await world.running;
    expect(server.replies).toEqual([{ id: ASK_ID, result }]);
  }
});
