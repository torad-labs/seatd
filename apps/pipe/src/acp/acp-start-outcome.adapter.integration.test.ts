import { expect, test } from "bun:test";
import { controlLine, findControlReply } from "./_acp-fake.ts";
import { completeMcp, INPUT, OK_RESULT, openWorld, reply, requests } from "./_acp-start-approval.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField, wireObject } from "./acp-json.policy.ts";

function failure(text: string): JsonRecord {
  return { result: { isError: true, content: [{ type: "text", text }] } };
}

test("parallel folder decisions return to their own callers, each with the arguments Desktop allowed", async () => {
  const world = await openWorld();
  try {
    const first = world.call();
    await waitUntil(() => requests(world.emitted, "can_use_tool").length === 1);
    const second = world.call({ ...INPUT, cwd: "/second folder" });
    await waitUntil(() => requests(world.emitted, "can_use_tool").length === 2);
    const [one, two] = requests(world.emitted, "can_use_tool");
    world.stdin.push(reply(two, { behavior: "deny", message: "Folder not authorized." }));
    const changed = { ...INPUT, cwd: "/changed" };
    world.stdin.push(reply(one, { behavior: "allow", updatedInput: changed }));
    const reason = "Desktop declined the call: Folder not authorized.";
    expect(await second).toMatchObject(failure(reason));
    await waitUntil(() => requests(world.emitted, "mcp_message").length === 1);
    const [forwarded] = requests(world.emitted, "mcp_message");
    completeMcp(world, forwarded);
    expect(await first).toMatchObject({ result: OK_RESULT });
    const sent = recordField(recordField(recordField(forwarded, "request"), "message"), "params");
    expect(sent?.arguments).toEqual(changed);
    const cards = world.emitted
      .flatMap((line) => arrayField(recordField(line, "message"), "content"))
      .filter(isJsonRecord)
      .filter((block) => block.type === "tool_result");
    expect(cards).toContainEqual(
      wireObject([
        ["type", "tool_result"],
        ["tool_use_id", recordField(two, "request")?.tool_use_id],
        ["content", reason],
        ["is_error", true],
      ]),
    );
    expect(requests(world.emitted, "mcp_message")).toHaveLength(1);
  } finally {
    await world.close();
  }
});

test("a failed request and a replacement typed over the next request each cancel only their own launch", async () => {
  const world = await openWorld();
  try {
    const calling = world.call();
    await waitUntil(() => requests(world.emitted, "can_use_tool").length === 1);
    const [ask] = requests(world.emitted, "can_use_tool");
    world.stdin.push({
      type: "control_response",
      response: wireObject([
        ["request_id", ask?.request_id],
        ["subtype", "error"],
        ["error", "Unavailable"],
      ]),
    });
    expect(await calling).toMatchObject(failure("Desktop approval failed: Unavailable"));
    expect(requests(world.emitted, "mcp_message")).toHaveLength(0);
    const replacement = world.call();
    await waitUntil(() => requests(world.emitted, "can_use_tool").length === 2);
    const [, next] = requests(world.emitted, "can_use_tool");
    expect(next?.request_id).not.toBe(ask?.request_id);
    world.stdin.push({ type: "user", message: { role: "user", content: "Do something else." } });
    expect(await replacement).toMatchObject(failure("Session approval cancelled by a new chat message."));
    expect(requests(world.emitted, "mcp_message")).toHaveLength(0);
  } finally {
    await world.close();
  }
});

test("an approval nobody answers is withdrawn when its caller hangs up, and an answer that comes after that starts nothing", async () => {
  const world = await openWorld();
  try {
    const caller = new AbortController();
    const calling = world.call(INPUT, { signal: caller.signal }).catch((error: unknown) => error);
    await waitUntil(() => requests(world.emitted, "can_use_tool").length === 1);
    const [ask] = requests(world.emitted, "can_use_tool");
    caller.abort();
    await calling;
    await waitUntil(() => world.emitted.some((line) => line.type === "control_cancel_request"));
    world.stdin.push(reply(ask, { behavior: "allow", updatedInput: INPUT }));
    world.stdin.push(controlLine("after", { subtype: "get_binary_version" }));
    await waitUntil(() => findControlReply(world.emitted, "after") !== undefined);
    expect(requests(world.emitted, "mcp_message")).toHaveLength(0);
  } finally {
    await world.close();
  }
});

test("non-typed updates never answer or withdraw an open session approval", async () => {
  const world = await openWorld();
  try {
    const calling = world.call();
    await waitUntil(() => requests(world.emitted, "can_use_tool").length === 1);
    const [ask] = requests(world.emitted, "can_use_tool");
    for (const [key, marker] of [
      ["text_not_typed", true],
      ["isSynthetic", true],
      ["initiator", "other"],
    ] as const) {
      world.stdin.push(
        wireObject([
          ["type", "user"],
          [key, marker],
          ["message", { role: "user", content: "<ci-monitor-event>Build failed</ci-monitor-event>" }],
        ]),
      );
      world.stdin.push(controlLine(key, { subtype: "get_binary_version" }));
      await waitUntil(() => findControlReply(world.emitted, key) !== undefined, key);
      expect(
        world.emitted.some((line) => line.type === "control_cancel_request"),
        key,
      ).toBe(false);
      expect(requests(world.emitted, "mcp_message"), key).toEqual([]);
    }
    world.stdin.push(reply(ask, { behavior: "allow" }));
    await waitUntil(() => requests(world.emitted, "mcp_message").length > 0);
    const [call] = requests(world.emitted, "mcp_message");
    if (call !== undefined) {
      completeMcp(world, call);
    }
    expect(await calling).toMatchObject({ result: OK_RESULT });
    expect(recordField(call, "request")?.subtype).toBe("mcp_message");
  } finally {
    await world.close();
  }
});

test("a failure after approval reaches the caller without becoming an approval failure", async () => {
  const world = await openWorld();
  try {
    const calling = world.call();
    await waitUntil(() => requests(world.emitted, "can_use_tool").length === 1);
    world.stdin.push(reply(requests(world.emitted, "can_use_tool")[0], { behavior: "allow" }));
    await waitUntil(() => requests(world.emitted, "mcp_message").length === 1);
    const [forwarded] = requests(world.emitted, "mcp_message");
    const result = failure("Could not create worktree.");
    const rpc = { jsonrpc: "2.0", id: 1, ...result };
    world.stdin.push(reply(forwarded, wireObject([["mcp_response", rpc]])));
    expect(await calling).toEqual(rpc);
  } finally {
    await world.close();
  }
});

const START = "mcp__ccd_session__start_session";

test("a launch rule governs suggested sessions too, and a deny supersedes an outstanding ask", async () => {
  const world = await openWorld({ hook: () => ({}) });
  try {
    const set = async (id: string, permissions: JsonRecord): Promise<unknown> => {
      world.stdin.push(controlLine(id, { subtype: "apply_flag_settings", settings: { permissions } }));
      await waitUntil(() => findControlReply(world.emitted, id) !== undefined);
      return recordField(findControlReply(world.emitted, id), "response")?.subtype;
    };
    expect(await set("deny-1", { deny: [START] })).toBe("success");
    expect(await world.call()).toMatchObject({ result: { isError: true } });
    expect(requests(world.emitted, "can_use_tool")).toHaveLength(0);
    expect(requests(world.emitted, "mcp_message")).toHaveLength(0);

    expect(await set("ask", { ask: [START] })).toBe("success");
    const proposal = { initiation: "own_initiative", title: "Test launch", prompt: "Review this." };
    const calling = world.call(proposal);
    await waitUntil(() => requests(world.emitted, "can_use_tool").length > 0);
    const [approval] = requests(world.emitted, "can_use_tool");
    expect(recordField(approval, "request")).toMatchObject(
      wireObject([
        ["input", proposal],
        ["server_policy_ask_only", false],
        ["decision_reason_type", "rule"],
      ]),
    );
    expect(await set("deny", { deny: [START] })).toBe("success");
    world.stdin.push(reply(approval, { behavior: "allow", updatedInput: proposal }));
    expect(await calling).toMatchObject({ result: { isError: true } });
    expect(await set("unsupported", { deny: [], allow: ["Bash"], defaultMode: "plan" })).toBe("error");
    expect(await world.call()).toMatchObject({ result: { isError: true } });
    expect(requests(world.emitted, "can_use_tool")).toHaveLength(1);
    expect(requests(world.emitted, "mcp_message")).toHaveLength(0);
    expect(await set("clear", { deny: [], ask: [] })).toBe("success");
    const normal = world.call(proposal);
    await waitUntil(() => requests(world.emitted, "mcp_message").length > 0);
    completeMcp(world, requests(world.emitted, "mcp_message")[0]);
    expect(await normal).toMatchObject({ result: OK_RESULT });
  } finally {
    await world.close();
  }
});

test("dontAsk withdraws the open card, ignores late approval and refuses the next call locally", async () => {
  const world = await openWorld();
  try {
    const calling = world.call();
    await waitUntil(() => requests(world.emitted, "can_use_tool").length === 1);
    const [ask] = requests(world.emitted, "can_use_tool");
    world.stdin.push(controlLine("restrict", { subtype: "set_permission_mode", mode: "dontAsk" }));
    await waitUntil(() => findControlReply(world.emitted, "restrict") !== undefined);
    world.stdin.push(reply(ask, { behavior: "allow" }));
    world.stdin.push(controlLine("ping", { subtype: "get_binary_version" }));
    await waitUntil(() => findControlReply(world.emitted, "ping") !== undefined);
    const [call] = requests(world.emitted, "mcp_message");
    if (call !== undefined) {
      completeMcp(world, call);
    }
    expect(await calling).toMatchObject({ result: { isError: true } });
    expect(requests(world.emitted, "mcp_message")).toHaveLength(0);
    expect(await world.call()).toMatchObject(
      failure("This call requires Desktop approval, but dontAsk prevents a request."),
    );
    expect(requests(world.emitted, "can_use_tool")).toHaveLength(1);
    expect(requests(world.emitted, "mcp_message")).toHaveLength(0);
  } finally {
    await world.close();
  }
});
