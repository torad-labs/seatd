import { expect, test } from "bun:test";
import { controlLine, findControlReply } from "./_acp-fake.ts";
import {
  askAcpStart,
  callMetaOf,
  completeMcp,
  INPUT,
  OK_RESULT,
  openWorld,
  reply,
  requests,
  SERVER,
  toolUseIdOf,
} from "./_acp-start-approval.ts";
import { waitUntil } from "./_acp-wait.ts";
import { TOOL_USE_ID_META_KEY } from "./acp-desktop-tools.policy.ts";
import { arrayField, isJsonRecord, recordField, wireObject } from "./acp-json.policy.ts";

test("a direct loopback session launch waits for Desktop and never forwards a refused place", async () => {
  const started = await openWorld();
  try {
    const calling = started.call();
    await waitUntil(
      () =>
        requests(started.emitted, "can_use_tool").length + requests(started.emitted, "mcp_message").length >
        0,
    );
    const [approval] = requests(started.emitted, "can_use_tool");
    const [forwarded] = requests(started.emitted, "mcp_message");
    // Release either path before asserting so an unexpected MCP forward cannot hold the fixture open.
    if (forwarded === undefined) {
      started.stdin.push(reply(approval, { behavior: "deny", message: "No" }));
    } else {
      completeMcp(started, forwarded);
    }
    expect(await calling).toMatchObject({ result: { isError: true } });
    expect(recordField(approval, "request")).toMatchObject(
      wireObject([
        ["tool_name", "mcp__ccd_session__start_session"],
        ["input", INPUT],
        ["mcp_server", { name: SERVER, source: "sdk" }],
        ["server_policy_ask_only", true],
      ]),
    );
    expect(recordField(approval, "request")).not.toHaveProperty("ask_only_false_cause");
    expect(forwarded).toBeUndefined();
  } finally {
    await started.close();
  }
});

test("a malformed replacement input cannot grant a one-time launch", async () => {
  const world = await openWorld();
  try {
    askAcpStart(world);
    await waitUntil(() => requests(world.emitted, "can_use_tool").length === 1);
    const [approval] = requests(world.emitted, "can_use_tool");
    world.stdin.push(reply(approval, { behavior: "allow", updatedInput: null }));
    await waitUntil(() => world.driverAnswer() !== undefined);
    expect(world.driverAnswer()).toEqual({
      id: "start-place",
      decision: "refuse",
      text: "The user did not allow this call, so it was not run.",
    });
  } finally {
    await world.close();
  }
});

test("a matching Desktop approval is consumed once by the corresponding MCP launch", async () => {
  const started = await openWorld();
  try {
    askAcpStart(started);
    await waitUntil(() => requests(started.emitted, "can_use_tool").length === 1);
    const agyRequest = recordField(requests(started.emitted, "can_use_tool")[0], "request");
    expect(agyRequest).toMatchObject(
      wireObject([
        ["tool_name", "mcp__ccd_session__start_session"],
        ["mcp_server", { name: SERVER, source: "sdk" }],
        ["server_policy_ask_only", true],
      ]),
    );
    expect(agyRequest).not.toHaveProperty("ask_only_false_cause");
    started.stdin.push(
      reply(requests(started.emitted, "can_use_tool")[0], { behavior: "allow", updatedInput: INPUT }),
    );
    await waitUntil(() => started.driverAnswer() !== undefined);
    const first = started.call(INPUT, {
      meta: { [TOOL_USE_ID_META_KEY]: "caller-spoof", "trace/id": "keep-me" },
    });
    await waitUntil(() => requests(started.emitted, "mcp_message").length === 1);
    expect(requests(started.emitted, "can_use_tool")).toHaveLength(1);
    const approvedToolUseId = toolUseIdOf(requests(started.emitted, "can_use_tool")[0]);
    expect(approvedToolUseId.length).toBeGreaterThan(0);
    expect(callMetaOf(requests(started.emitted, "mcp_message")[0])).toEqual({
      "trace/id": "keep-me",
      [TOOL_USE_ID_META_KEY]: approvedToolUseId,
    });
    completeMcp(started, requests(started.emitted, "mcp_message")[0]);
    expect(await first).toMatchObject({ result: OK_RESULT });
    const repeated = started.call();
    await waitUntil(
      () =>
        requests(started.emitted, "can_use_tool").length + requests(started.emitted, "mcp_message").length >
        2,
    );
    const [, forwarded] = requests(started.emitted, "mcp_message");
    if (forwarded === undefined) {
      started.stdin.push(
        reply(requests(started.emitted, "can_use_tool")[1], { behavior: "deny", message: "No" }),
      );
    } else {
      completeMcp(started, forwarded);
    }
    expect(await repeated).toMatchObject({ result: { isError: true } });
    expect(requests(started.emitted, "mcp_message")).toHaveLength(1);
  } finally {
    await started.close();
  }
});

test("Desktop still owns the folder approval after listing connectors and receives the approved launch intact", async () => {
  const started = await openWorld();
  try {
    started.stdin.push(controlLine("status", { subtype: "mcp_status" }));
    await waitUntil(() => findControlReply(started.emitted, "status") !== undefined);
    const response = recordField(findControlReply(started.emitted, "status"), "response");
    const server = arrayField(recordField(response, "response"), "mcpServers")
      .filter(isJsonRecord)
      .find((row) => row.name === SERVER);
    // A config here makes Desktop see a second, external server claiming its internal name.
    expect(server).toMatchObject({ scope: "dynamic" });
    expect(server).not.toHaveProperty("config");

    const input = { ...INPUT, cwd: "/other folder", prompt: "First line\nSecond line ✓" };
    const calling = started.call(input);
    await waitUntil(() => requests(started.emitted, "can_use_tool").length === 1);
    const [approval] = requests(started.emitted, "can_use_tool");
    started.stdin.push(reply(approval, { behavior: "allow" }));
    await waitUntil(() => requests(started.emitted, "mcp_message").length === 1);
    const [forwarded] = requests(started.emitted, "mcp_message");
    completeMcp(started, forwarded);
    expect(await calling).toMatchObject({ result: OK_RESULT });
    expect(recordField(approval, "request")).toMatchObject(
      wireObject([
        ["mcp_server", { name: SERVER, source: "sdk" }],
        ["server_policy_ask_only", true],
        ["input", input],
      ]),
    );
    const message = recordField(recordField(forwarded, "request"), "message");
    const approvalToolUseId = toolUseIdOf(approval);
    expect(approvalToolUseId.length).toBeGreaterThan(0);
    expect(recordField(message, "params")?.arguments).toEqual(input);
    expect(callMetaOf(forwarded)).toEqual({ [TOOL_USE_ID_META_KEY]: approvalToolUseId });
  } finally {
    await started.close();
  }
});

test("interrupt withdraws the pending place prompt and a late allow cannot start that session", async () => {
  const started = await openWorld();
  try {
    const calling = started.call();
    await waitUntil(() => requests(started.emitted, "can_use_tool").length === 1);
    const [approval] = requests(started.emitted, "can_use_tool");
    started.stdin.push(controlLine("stop-place", { subtype: "interrupt" }));
    expect(await calling).toMatchObject({ result: { isError: true } });
    expect(started.emitted).toContainEqual(
      wireObject([
        ["type", "control_cancel_request"],
        ["request_id", approval?.request_id],
      ]),
    );
    started.stdin.push(reply(approval, { behavior: "allow", updatedInput: INPUT }));
    started.endTurn();
    await waitUntil(() => started.emitted.some((line) => line.type === "result"));
    const next = started.call();
    await waitUntil(() => requests(started.emitted, "can_use_tool").length === 2);
    started.stdin.push(reply(requests(started.emitted, "can_use_tool")[1], { behavior: "deny" }));
    expect(await next).toMatchObject({ result: { isError: true } });
    expect(requests(started.emitted, "mcp_message")).toHaveLength(0);
  } finally {
    await started.close();
  }
});
