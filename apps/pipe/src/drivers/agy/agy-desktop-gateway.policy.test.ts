import { expect, test } from "bun:test";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import type { Command, Observation } from "../../stream/operation.types.ts";
import { wireNames } from "../../stream/operation-keys.policy.ts";
import { required } from "../../stream/operation-value.policy.ts";
import type { desktopCommand } from "../../translators/desktop-operations.policy.ts";
import { encodeDesktop } from "../../translators/desktop-wire.policy.ts";
import { decodeLine, project } from "./_desktop-stdio.adapter.ts";
import { DirectHooks } from "./agy-direct-hooks.service.ts";

function opening(extra: JsonRecord = {}): ReturnType<typeof desktopCommand> {
  const payload = {
    agentSdkVersion: "0.3.358",
    appendSystemPrompt: "Private instructions",
    systemPromptSnapshot: true,
    forwardSubagentText: true,
    hooks: {
      [wireNames.preToolUse]: [
        { matcher: "Read|Write", hookCallbackIds: ["read"] },
        { matcher: "mcp__.*", hookCallbackIds: ["host"] },
      ],
      [wireNames.userPromptSubmit]: [{ hookCallbackIds: ["submit"] }],
      [wireNames.stop]: [{ hookCallbackIds: ["stop"] }],
    },
    sdkMcpServers: ["Tools"],
    sdkMcpServerConfigs: { [wireNames.tools]: { dataFlowServer: {}, tools: [] } },
    sdkMcpServerManifests: { [wireNames.tools]: { toolsListResult: { tools: [] } } },
    codeRunningMcpTools: {},
    webSearchIsolationExemptMcpServers: [],
    toolAliases: {},
    supportedDialogKinds: [],
    promptSuggestions: true,
    perTaskStopAffordance: true,
    rapidFollowupPreempt: true,
    forwardNestedSubagentToolCalls: true,
    plugins: [],
    ...extra,
  };
  return decodeLine(encodeDesktop({ type: "control_request", id: "gateway", name: "initialize", payload }));
}
test("manager request preserves SDK tools and preflight while excluding unsupported effects", async () => {
  const command = opening();
  expect(command.kind).toBe("open");
  if (command.kind !== "open") {
    throw new Error("missing registration");
  }
  expect(command.tools?.sdkNames).toEqual(["Tools"]);
  expect(command.desktop?.omitted).toContain("hooks.Stop");
  const events: Observation[] = [];
  const callbacks = new DirectHooks((event) => events.push(event));
  callbacks.cwd = "/test";
  callbacks.configure(command.desktop);
  const pending = callbacks.reviewPrompt("Sample");
  await Promise.resolve();
  const e = required(events[0]);
  expect(e.kind).toBe("promptReview");
  expect(callbacks.answer({ id: "other", kind: "hostReply", result: {} })).toBe("expired");
  expect(callbacks.answer({ id: e.id, kind: "hostReply", result: { decision: "block" } })).toBe("answered");
  expect(await pending).toBe("review_blocked");
  expect(callbacks.answer({ id: e.id, kind: "hostReply", result: {} })).toBe("expired");
  callbacks.close();
});
test("an opening always opens, and what AGY has no place for is named to Desktop", () => {
  const asked = (extra: JsonRecord): Extract<Command, { kind: "open" }> => {
    const command = opening(extra);
    if (command.kind !== "open") {
      throw new Error(`refused as ${command.kind}`);
    }
    return command;
  };
  for (const [extra, name] of [
    [{ unsupportedKey: true }, "unsupportedKey"],
    [{ hooks: { [wireNames.stop]: [{ hookCallbackIds: ["required"], onFailure: "block" }] } }, "hooks.Stop"],
    [{ sdkMcpServers: ["Tools", ".."] }, "sdkMcpServers"],
    [{ settings: { effortLevel: "beyond" } }, "settings.effortLevel"],
    [{ systemPrompt: { type: "preset", preset: "claude_code" } }, "systemPrompt"],
    [{ mcpServers: { broken: { type: "http" }, whole: { command: "true" } } }, "mcpServers.broken"],
  ] as const) {
    expect(asked(extra).desktop?.omitted).toContain(name);
  }
  // Desktop's next release, and nothing else changed, leaves nothing more out than this one does.
  expect(asked({ agentSdkVersion: "9.9.9" })).toEqual(asked({}));
  // What Desktop says of its own servers is never a program to run: the name is all that is registered.
  expect(asked({ sdkMcpServerConfigs: { [wireNames.tools]: { command: "forbidden" } } }).tools).toEqual(
    asked({}).tools,
  );
  // A review whose matcher cannot be read is asked for every call, never for none.
  const unread = [{ matcher: "(", hookCallbackIds: ["review"] }];
  expect(asked({ hooks: { [wireNames.preToolUse]: unread } }).desktop?.reviews).toEqual([
    { matcher: "*", callback: "review" },
  ]);
});
test("the short opening Desktop sends to read a session's commands opens too", () => {
  const payload = {
    systemPrompt: [""],
    plugins: [{ type: "local", path: "/p" }],
    agentSdkVersion: "0.3.358",
  };
  expect(
    decodeLine(encodeDesktop({ type: "control_request", id: "short", name: "initialize", payload })),
  ).toEqual({
    kind: "open",
    id: "short",
    desktop: { instructions: "", reviews: [], prompts: [], omitted: ["plugins"] },
  });
});

test("return the installed launch contract separately from the native version", () => {
  const frames = project([
    { kind: "ready", id: "start", model: "example", conversation: "owner" },
    { kind: "version", id: "version", facts: { version: "1.6.5" } },
  ]).map((row) => JSON.stringify(row));
  expect(JSON.parse(required(frames[2])).response.response).toEqual({
    version: "2.1.358",
    [wireNames.nativeVersion]: "1.6.5",
    [wireNames.providerBridge]: "seatd",
  });
  const init = JSON.parse(required(frames[0]));
  expect(init.mcp_servers).toEqual([]);
  expect(init.tools).toEqual([]);
  const { response } = JSON.parse(required(frames[1]));
  expect(response.request_id).toBe("start");
  for (const value of [init, response.response]) {
    expect(value.claude_code_version).toBe("2.1.358");
    expect(value.provider_bridge).toBe("seatd");
    expect(value.capabilities).toEqual(["ui_surface_v1"]);
  }
});
