import { expect, test } from "bun:test";
import { ASK_REASON, hookDecision } from "./_acp-desktop-hook.ts";
import { controlLine, findControlReply } from "./_acp-fake.ts";
import { askOf } from "./_acp-fake-connection.ts";
import {
  APPROVAL_REFUSAL,
  type ApprovalWorld,
  askAcpStart,
  callMetaOf,
  completeMcp,
  INPUT,
  OK_RESULT,
  openWorld,
  refuseMcp,
  reply,
  requests,
  SERVER,
  toolUseIdOf,
} from "./_acp-start-approval.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
import { TOOL_USE_ID_META_KEY } from "./acp-desktop-tools.policy.ts";
import { recordField, stringField, wireObject } from "./acp-json.policy.ts";
import { START_SESSION } from "./acp-launch-rules.policy.ts";

/*
 * Desktop starts a session in another folder only when its own PreToolUse hook ran for that call, or a person allowed
 * the call on a card: in bypass mode it answers a permission request with a bare allow that approves no folder. The
 * Desktop here keeps that rule, so a session that skips the hook, or forwards the call under another id, is refused as
 * a person's was.
 */

const SETTINGS_SERVER = "ccd_settings";
const SETTINGS = { key: "auto_archive_on_pr_close", value: "false" };

/** A Desktop in bypass mode: its hook notes the call, and its server starts only a call the hook noted. */
async function notingWorld(): Promise<{
  readonly world: ApprovalWorld;
  serve(): Promise<void>;
}> {
  const noted = new Set<string>();
  const world = await openWorld({
    hook: (input: JsonRecord): JsonRecord => {
      noted.add(stringField(input, "tool_use_id") ?? "");
      return {};
    },
  });
  return {
    world,
    serve: async (): Promise<void> => {
      await waitUntil(() => requests(world.emitted, "mcp_message").length === 1);
      const [forwarded] = requests(world.emitted, "mcp_message");
      if (noted.has(stringField(callMetaOf(forwarded), TOOL_USE_ID_META_KEY) ?? "")) {
        completeMcp(world, forwarded);
      } else {
        refuseMcp(world, forwarded);
      }
    },
  };
}

test("in bypass mode the first start in another folder works, and nobody is asked", async () => {
  const { world, serve } = await notingWorld();
  try {
    askAcpStart(world);
    await waitUntil(() => world.driverAnswer() !== undefined);
    expect(world.driverAnswer()).toEqual({ id: "start-place", decision: "allow" });
    const calling = world.call();
    await serve();
    expect(await calling, APPROVAL_REFUSAL).toMatchObject({ result: OK_RESULT });
    expect(requests(world.emitted, "can_use_tool")).toHaveLength(0);
    const checks = requests(world.emitted, "hook_callback");
    expect(checks).toHaveLength(1);
    const asked = recordField(checks[0], "request");
    expect(asked?.callback_id).toBe("hook_0");
    expect(recordField(asked, "input")).toMatchObject(
      wireObject([
        ["hook_event_name", "PreToolUse"],
        ["permission_mode", "bypassPermissions"],
        ["tool_name", START_SESSION],
        ["tool_input", INPUT],
        ["mcp_server", { name: SERVER, source: "sdk" }],
      ]),
    );
  } finally {
    await world.close();
  }
});

test("a start that reaches the bridge with no leave waiting is checked there, and works too", async () => {
  const { world, serve } = await notingWorld();
  try {
    const calling = world.call();
    await serve();
    expect(await calling, APPROVAL_REFUSAL).toMatchObject({ result: OK_RESULT });
    expect(requests(world.emitted, "can_use_tool")).toHaveLength(0);
  } finally {
    await world.close();
  }
});

test("when Desktop's hook asks, the person is asked once and the call goes on under the card they allowed", async () => {
  const world = await openWorld({ mode: "default" });
  try {
    askAcpStart(world);
    await waitUntil(() => requests(world.emitted, "can_use_tool").length === 1);
    const [card] = requests(world.emitted, "can_use_tool");
    expect(recordField(card, "request")).toMatchObject(
      wireObject([
        ["decision_reason", ASK_REASON],
        ["decision_reason_type", "hook"],
      ]),
    );
    const [check] = requests(world.emitted, "hook_callback");
    expect(toolUseIdOf(check)).toBe(toolUseIdOf(card));
    // Desktop writes its own arguments into the approval, and expects them back with the call.
    const approved = { ...INPUT, _consent: "granted" };
    world.stdin.push(reply(card, { behavior: "allow", updatedInput: approved }));
    await waitUntil(() => world.driverAnswer() !== undefined);
    const calling = world.call();
    await waitUntil(() => requests(world.emitted, "mcp_message").length === 1);
    const [forwarded] = requests(world.emitted, "mcp_message");
    completeMcp(world, forwarded);
    expect(await calling).toMatchObject({ result: OK_RESULT });
    const message = recordField(recordField(forwarded, "request"), "message");
    expect(recordField(message, "params")).toMatchObject({
      arguments: approved,
      _meta: { [TOOL_USE_ID_META_KEY]: toolUseIdOf(card) },
    });
    expect(requests(world.emitted, "can_use_tool")).toHaveLength(1);
    expect(requests(world.emitted, "hook_callback")).toHaveLength(1);
  } finally {
    await world.close();
  }
});

test("a call Desktop's hook refuses is not run, and agy reads Desktop's reason", async () => {
  const reason = "Start sessions only on the user's own words.";
  const world = await openWorld({ hook: () => hookDecision("deny", reason) });
  try {
    askAcpStart(world);
    await waitUntil(() => world.driverAnswer() !== undefined);
    expect(world.driverAnswer()).toEqual({ id: "start-place", decision: "refuse", text: reason });
    expect(await world.call()).toMatchObject({
      result: { isError: true, content: [{ type: "text", text: reason }] },
    });
    expect(requests(world.emitted, "can_use_tool")).toHaveLength(0);
    expect(requests(world.emitted, "mcp_message")).toHaveLength(0);
  } finally {
    await world.close();
  }
});

test("every tool Desktop serves is checked, with the arguments Desktop's hook gave", async () => {
  const filled = { ...SETTINGS, _setupAnswer: true };
  const world = await openWorld({
    servers: [SERVER, SETTINGS_SERVER],
    hook: () => hookDecision("allow", "", filled),
  });
  try {
    const calling = world.call(SETTINGS, { server: SETTINGS_SERVER, tool: "set_setting" });
    await waitUntil(() => requests(world.emitted, "mcp_message").length === 1);
    const [forwarded] = requests(world.emitted, "mcp_message");
    completeMcp(world, forwarded);
    expect(await calling).toMatchObject({ result: OK_RESULT });
    const message = recordField(recordField(forwarded, "request"), "message");
    expect(recordField(message, "params")?.arguments).toEqual(filled);
    expect(callMetaOf(forwarded)).toEqual({
      [TOOL_USE_ID_META_KEY]: toolUseIdOf(requests(world.emitted, "hook_callback")[0]),
    });
  } finally {
    await world.close();
  }
});

test("no allow rule stands in for the person when Desktop's hook asks", async () => {
  const world = await openWorld();
  try {
    const allow = { subtype: "apply_flag_settings", settings: { permissions: { allow: [START_SESSION] } } };
    world.stdin.push(controlLine("allow", allow));
    await waitUntil(() => findControlReply(world.emitted, "allow") !== undefined);
    askAcpStart(world);
    await waitUntil(() => requests(world.emitted, "can_use_tool").length === 1);
    expect(world.driverAnswer()).toBeUndefined();
  } finally {
    await world.close();
  }
});

test("in dontAsk mode a call Desktop's hook asks about is refused without a card", async () => {
  const world = await openWorld({ mode: "dontAsk" });
  try {
    askAcpStart(world);
    await waitUntil(() => world.driverAnswer() !== undefined);
    expect(world.driverAnswer()).toMatchObject({ decision: "refuse" });
    expect(await world.call()).toMatchObject({ result: { isError: true } });
    expect(requests(world.emitted, "can_use_tool")).toHaveLength(0);
    expect(requests(world.emitted, "mcp_message")).toHaveLength(0);
  } finally {
    await world.close();
  }
});

test("a Stop while Desktop checks a call refuses it, and Desktop's late answer runs nothing", async () => {
  const world = await openWorld({ hook: "silent" });
  try {
    askAcpStart(world);
    await waitUntil(() => requests(world.emitted, "hook_callback").length === 1);
    world.stdin.push(controlLine("stop", { subtype: "interrupt" }));
    await waitUntil(() => world.driverAnswer() !== undefined);
    expect(world.driverAnswer()).toMatchObject({ id: "start-place", decision: "refuse" });
    world.stdin.push(reply(requests(world.emitted, "hook_callback")[0], {}));
    world.stdin.push(controlLine("after", { subtype: "mcp_status" }));
    await waitUntil(() => findControlReply(world.emitted, "after") !== undefined);
    expect(world.driverAnswerCount()).toBe(1);
  } finally {
    await world.close();
  }
});

test("a server that is not Desktop's own is never checked with Desktop", async () => {
  const world = await openWorld();
  try {
    const call: JsonRecord = wireObject([
      ["ServerName", "ccd.session"],
      ["ToolName", "start_session"],
      ["Arguments", INPUT],
    ]);
    world.agy.emit(askOf({ toolCallId: "other", name: "call_mcp_tool", rawInput: call }));
    await waitUntil(() => world.driverAnswer() !== undefined);
    expect(world.driverAnswer()).toEqual({ id: "other", decision: "allow" });
    expect(requests(world.emitted, "hook_callback")).toHaveLength(0);
  } finally {
    await world.close();
  }
});
