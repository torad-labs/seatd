import { expect, test } from "bun:test";
import { controlLine, findControlReply } from "./_acp-fake.ts";
import {
  APPROVAL_REFUSAL,
  askAcpStart,
  CHANGE_REFUSAL,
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
import { TOOL_USE_ID_META_KEY } from "./acp-desktop-tools.policy.ts";
import { recordField, wireObject } from "./acp-json.policy.ts";

const SETTINGS = { key: "auto_archive_on_pr_close", value: "false" };
const SETTINGS_SERVER = "ccd_settings";
const SETTINGS_TOOL = "set_setting";
const NON_APPROVAL_REFUSAL = "The window could not be read (it is not this one).";

test("an approval-class refusal is presented as a card and retried once on allow", async () => {
  const started = await openWorld(undefined, [SERVER, SETTINGS_SERVER]);
  try {
    const calling = started.call(SETTINGS, {
      server: SETTINGS_SERVER,
      tool: SETTINGS_TOOL,
      meta: { [TOOL_USE_ID_META_KEY]: "caller-spoof", "trace/id": "keep-me" },
    });
    await waitUntil(() => requests(started.emitted, "mcp_message").length === 1);
    expect(callMetaOf(requests(started.emitted, "mcp_message")[0])).toEqual({ "trace/id": "keep-me" });
    refuseMcp(started, requests(started.emitted, "mcp_message")[0], APPROVAL_REFUSAL);
    await waitUntil(() => requests(started.emitted, "can_use_tool").length === 1);
    const [card] = requests(started.emitted, "can_use_tool");
    const cardToolUseId = toolUseIdOf(card);
    expect(cardToolUseId.length).toBeGreaterThan(0);
    expect(recordField(card, "request")).toMatchObject(
      wireObject([
        ["tool_name", "mcp__ccd_settings__set_setting"],
        ["input", SETTINGS],
        ["mcp_server", { name: SETTINGS_SERVER, source: "sdk" }],
        ["server_policy_ask_only", true],
      ]),
    );
    started.stdin.push(reply(card, { behavior: "allow" }));
    await waitUntil(() => requests(started.emitted, "mcp_message").length === 2);
    expect(callMetaOf(requests(started.emitted, "mcp_message")[1])).toEqual({
      "trace/id": "keep-me",
      [TOOL_USE_ID_META_KEY]: cardToolUseId,
    });
    completeMcp(started, requests(started.emitted, "mcp_message")[1]);
    expect(await calling).toMatchObject({ result: OK_RESULT });
    expect(requests(started.emitted, "mcp_message")).toHaveLength(2);

    // A second, plain request must get its own approval rather than inherit the first request's id.
    const afterFirst = requests(started.emitted, "mcp_message").length;
    const again = started.call(SETTINGS, { server: SETTINGS_SERVER, tool: SETTINGS_TOOL });
    await waitUntil(() => requests(started.emitted, "mcp_message").length === afterFirst + 1);
    refuseMcp(started, requests(started.emitted, "mcp_message")[afterFirst], APPROVAL_REFUSAL);
    await waitUntil(() => requests(started.emitted, "can_use_tool").length === 2);
    const [, next] = requests(started.emitted, "can_use_tool");
    expect(toolUseIdOf(next)).not.toBe(cardToolUseId);
    started.stdin.push(reply(next, { behavior: "allow" }));
    await waitUntil(() => requests(started.emitted, "mcp_message").length === afterFirst + 2);
    completeMcp(started, requests(started.emitted, "mcp_message")[afterFirst + 1]);
    expect(await again).toMatchObject({ result: OK_RESULT });
    expect(findControlReply(started.emitted, "init")).toBeDefined();
  } finally {
    await started.close();
  }
});

test("dismissal or interruption settles a change once and no late approval retries it", async () => {
  for (const [reason, decision] of [
    [
      "denied",
      {
        result: { isError: true, content: [{ type: "text", text: "Desktop declined the change: Not now" }] },
      },
    ],
    ["interrupted", { result: { isError: true } }],
  ] as const) {
    const started = await openWorld(undefined, [SERVER, SETTINGS_SERVER]);
    try {
      const calling = started.call(SETTINGS, { server: SETTINGS_SERVER, tool: SETTINGS_TOOL });
      await waitUntil(() => requests(started.emitted, "mcp_message").length === 1);
      refuseMcp(started, requests(started.emitted, "mcp_message")[0], APPROVAL_REFUSAL);
      await waitUntil(() => requests(started.emitted, "can_use_tool").length === 1);
      const [card] = requests(started.emitted, "can_use_tool");
      const cancellations: ReturnType<typeof wireObject>[] = [];
      if (reason === "denied") {
        started.stdin.push(reply(card, { behavior: "deny", message: "Not now" }));
      } else {
        started.stdin.push(controlLine("stop-change", { subtype: "interrupt" }));
        cancellations.push(
          wireObject([
            ["type", "control_cancel_request"],
            ["request_id", card?.request_id],
          ]),
        );
      }
      expect(await calling, reason).toMatchObject(decision);
      expect(
        started.emitted.filter((line) => line.type === "control_cancel_request"),
        reason,
      ).toEqual(cancellations);
      started.stdin.push(reply(card, { behavior: "allow" }));
      started.stdin.push(controlLine("after", { subtype: "get_binary_version" }));
      await waitUntil(() => findControlReply(started.emitted, "after") !== undefined);
      expect(requests(started.emitted, "mcp_message"), reason).toHaveLength(1);
      expect(requests(started.emitted, "can_use_tool"), reason).toHaveLength(1);
    } finally {
      await started.close();
    }
  }
});

test("dontAsk refuses with the reason and never presents a card", async () => {
  const started = await openWorld(undefined, [SERVER, SETTINGS_SERVER]);
  try {
    started.stdin.push(controlLine("mode-dont-ask", { subtype: "set_permission_mode", mode: "dontAsk" }));
    await waitUntil(() => findControlReply(started.emitted, "mode-dont-ask") !== undefined);
    const calling = started.call(SETTINGS, { server: SETTINGS_SERVER, tool: SETTINGS_TOOL });
    await waitUntil(() => requests(started.emitted, "mcp_message").length === 1);
    refuseMcp(started, requests(started.emitted, "mcp_message")[0], APPROVAL_REFUSAL);
    expect(await calling).toMatchObject({
      result: {
        isError: true,
        content: [
          { type: "text", text: "This call requires Desktop approval, but dontAsk prevents a request." },
        ],
      },
    });
    expect(requests(started.emitted, "can_use_tool")).toHaveLength(0);
    expect(requests(started.emitted, "mcp_message")).toHaveLength(1);
  } finally {
    await started.close();
  }
});

const EXPLICIT_REJECTION = "The user explicitly rejected the approval for this change.";

const LEADING_PHRASE_REJECTION =
  "The app did not get the user's approval for this change because the user declined the card.";

test("only an explicit missing approval step permits a retry; other refusals pass through verbatim", async () => {
  const started = await openWorld(undefined, [SERVER, SETTINGS_SERVER]);
  try {
    const refusals = [EXPLICIT_REJECTION, CHANGE_REFUSAL, LEADING_PHRASE_REJECTION, NON_APPROVAL_REFUSAL];
    for (const [index, reason] of refusals.entries()) {
      const calling = started.call(SETTINGS, { server: SETTINGS_SERVER, tool: SETTINGS_TOOL });
      await waitUntil(() => requests(started.emitted, "mcp_message").length === index + 1, reason);
      refuseMcp(started, requests(started.emitted, "mcp_message")[index], reason);
      expect(await calling, reason).toMatchObject({
        result: { isError: true, content: [{ type: "text", text: reason }] },
      });
      expect(requests(started.emitted, "can_use_tool"), reason).toHaveLength(0);
      expect(requests(started.emitted, "mcp_message"), reason).toHaveLength(index + 1);
    }
  } finally {
    await started.close();
  }
});

test("a call to an sdk server Desktop never entrusted a manifest for never presents a card", async () => {
  const started = await openWorld(undefined, [SERVER]);
  try {
    const calling = started.call(SETTINGS, { server: "ccd_unknown", tool: SETTINGS_TOOL });
    await waitUntil(() => requests(started.emitted, "mcp_message").length === 1);
    refuseMcp(started, requests(started.emitted, "mcp_message")[0], APPROVAL_REFUSAL);
    expect(await calling).toMatchObject({
      result: {
        isError: true,
        content: [{ type: "text", text: APPROVAL_REFUSAL }],
      },
    });
    expect(requests(started.emitted, "can_use_tool")).toHaveLength(0);
    expect(requests(started.emitted, "mcp_message")).toHaveLength(1);
  } finally {
    await started.close();
  }
});

test("a place whose banked approval Desktop no longer honours gets a fresh card and runs on allow", async () => {
  const started = await openWorld();
  try {
    askAcpStart(started);
    await waitUntil(() => requests(started.emitted, "can_use_tool").length === 1);
    const firstToolUseId = toolUseIdOf(requests(started.emitted, "can_use_tool")[0]);
    started.stdin.push(
      reply(requests(started.emitted, "can_use_tool")[0], { behavior: "allow", updatedInput: INPUT }),
    );
    await waitUntil(() => started.driverAnswer() !== undefined);
    const calling = started.call();
    await waitUntil(() => requests(started.emitted, "mcp_message").length === 1);
    expect(callMetaOf(requests(started.emitted, "mcp_message")[0])).toEqual({
      [TOOL_USE_ID_META_KEY]: firstToolUseId,
    });
    refuseMcp(started, requests(started.emitted, "mcp_message")[0]);
    await waitUntil(() => requests(started.emitted, "can_use_tool").length === 2);
    const [, fresh] = requests(started.emitted, "can_use_tool");
    const freshToolUseId = toolUseIdOf(fresh);
    expect(freshToolUseId.length).toBeGreaterThan(0);
    expect(freshToolUseId).not.toBe(firstToolUseId);
    expect(recordField(fresh, "request")).toMatchObject(
      wireObject([
        ["tool_name", "mcp__ccd_session__start_session"],
        ["input", INPUT],
        ["server_policy_ask_only", true],
      ]),
    );
    started.stdin.push(reply(fresh, { behavior: "allow" }));
    await waitUntil(() => requests(started.emitted, "mcp_message").length === 2);
    expect(callMetaOf(requests(started.emitted, "mcp_message")[1])).toEqual({
      [TOOL_USE_ID_META_KEY]: freshToolUseId,
    });
    completeMcp(started, requests(started.emitted, "mcp_message")[1]);
    expect(await calling).toMatchObject({ result: OK_RESULT });
    expect(requests(started.emitted, "mcp_message")).toHaveLength(2);
  } finally {
    await started.close();
  }
});
