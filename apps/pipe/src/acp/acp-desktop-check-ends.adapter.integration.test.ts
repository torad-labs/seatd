import { expect, test } from "bun:test";
import { hookDecision } from "./_acp-desktop-hook.ts";
import { controlLine, findControlReply } from "./_acp-fake.ts";
import {
  type ApprovalWorld,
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
import type { JsonRecord } from "./acp.types.ts";
import { recordField, wireObject } from "./acp-json.policy.ts";
import { START_SESSION } from "./acp-launch-rules.policy.ts";

/*
 * What becomes of a call while Desktop still checks it, or between the turn it was asked in and the call itself: one
 * whose turn was stopped, whose caller hung up, or whose `agy` is gone, never runs, and Desktop is told to drop the
 * check; one that goes on is asked about once.
 */

const REFUSED = { result: { isError: true } };
const SUBAGENT = "conversation-of-a-subagent";
/** How long Desktop gives its hook here, in seconds. */
const HOOK_TIMEOUT = 0.02;
const WORDS = /\w/u;

/** The one check Desktop was asked for, once it was. */
async function checkOf(world: ApprovalWorld): Promise<JsonRecord | undefined> {
  await waitUntil(() => requests(world.emitted, "hook_callback").length === 1);
  return requests(world.emitted, "hook_callback")[0];
}

function isDropped(world: ApprovalWorld, check: JsonRecord | undefined): boolean {
  return world.emitted.some(
    (line) => line.type === "control_cancel_request" && line.request_id === check?.request_id,
  );
}

/** Ends the person's turn, and waits until Desktop was told so. */
async function endTurn(world: ApprovalWorld): Promise<void> {
  world.endTurn();
  await waitUntil(() => world.emitted.some((line) => line.type === "result"));
}

/** The call goes to Desktop and is answered there: what was forwarded, and what the caller was told. */
async function forwardCall(
  world: ApprovalWorld,
): Promise<{ readonly forwarded: JsonRecord | undefined; readonly told: JsonRecord }> {
  const calling = world.call();
  await waitUntil(() => requests(world.emitted, "mcp_message").length === 1);
  const [forwarded] = requests(world.emitted, "mcp_message");
  completeMcp(world, forwarded);
  return { forwarded, told: await calling };
}

/** A subagent asks leave to start the session, as its call `id`. */
function askFromSubagent(world: ApprovalWorld, id: string): void {
  const rawInput = wireObject([
    ["ServerName", SERVER],
    ["ToolName", "start_session"],
    ["Arguments", INPUT],
  ]);
  world.agy.emit({
    kind: "ask",
    id,
    call: { toolCallId: id, name: "call_mcp_tool", rawInput },
    subagent: SUBAGENT,
  });
}

test("a Stop while Desktop checks a call at the bridge refuses it, and a late answer runs nothing", async () => {
  const world = await openWorld({ hook: "silent" });
  try {
    const calling = world.call();
    const check = await checkOf(world);
    world.stdin.push(controlLine("stop", { subtype: "interrupt" }));
    expect(await calling).toMatchObject(REFUSED);
    expect(isDropped(world, check)).toBe(true);
    world.stdin.push(reply(check, {}));
    world.stdin.push(controlLine("after", { subtype: "mcp_status" }));
    await waitUntil(() => findControlReply(world.emitted, "after") !== undefined);
    expect(requests(world.emitted, "mcp_message")).toHaveLength(0);
  } finally {
    await world.close();
  }
});

test("a call that reaches the bridge after the Stop is refused, and Desktop is asked nothing", async () => {
  const world = await openWorld({ hook: () => ({}) });
  try {
    askAcpStart(world);
    await waitUntil(() => world.driverAnswer() !== undefined);
    world.stdin.push(controlLine("stop", { subtype: "interrupt" }));
    await waitUntil(() => world.agy.calls.some((call) => call.method === "stop"));
    expect(await world.call()).toMatchObject(REFUSED);
    expect(requests(world.emitted, "hook_callback")).toHaveLength(1);
    expect(requests(world.emitted, "mcp_message")).toHaveLength(0);
  } finally {
    await world.close();
  }
});

test("a call given leave between turns is refused when it comes after a Stop, and Desktop is asked nothing", async () => {
  const world = await openWorld({ hook: () => ({}) });
  try {
    await endTurn(world);
    askAcpStart(world);
    await waitUntil(() => world.driverAnswer() !== undefined);
    expect(world.driverAnswer()).toEqual({ id: "start-place", decision: "allow" });
    world.stdin.push(controlLine("stop", { subtype: "interrupt" }));
    await waitUntil(() => world.agy.calls.some((call) => call.method === "stop"));
    expect(await world.call()).toMatchObject(REFUSED);
    expect(requests(world.emitted, "hook_callback")).toHaveLength(1);
    expect(requests(world.emitted, "mcp_message")).toHaveLength(0);
  } finally {
    await world.close();
  }
});

test("a caller that hangs up while Desktop checks its call ends the check", async () => {
  const world = await openWorld({ hook: "silent" });
  try {
    const caller = new AbortController();
    const calling = world.call(INPUT, { signal: caller.signal }).catch((error: unknown) => error);
    const check = await checkOf(world);
    caller.abort();
    expect(await calling).toBeInstanceOf(Error);
    await waitUntil(() => isDropped(world, check), "Desktop told to drop the check");
    expect(requests(world.emitted, "mcp_message")).toHaveLength(0);
  } finally {
    await world.close();
  }
});

test("a call whose agy is lost while Desktop checks it is refused", async () => {
  const world = await openWorld({ hook: "silent" });
  try {
    const calling = world.call();
    const check = await checkOf(world);
    world.agy.closeIncoming();
    expect(await calling).toMatchObject(REFUSED);
    expect(isDropped(world, check)).toBe(true);
    expect(requests(world.emitted, "mcp_message")).toHaveLength(0);
  } finally {
    await world.close();
  }
});

test("a deny rule that arrives while Desktop checks a call refuses it, whatever the check says", async () => {
  const world = await openWorld({ hook: "silent" });
  try {
    const calling = world.call();
    const check = await checkOf(world);
    const deny = { subtype: "apply_flag_settings", settings: { permissions: { deny: [START_SESSION] } } };
    world.stdin.push(controlLine("deny", deny));
    await waitUntil(() => findControlReply(world.emitted, "deny") !== undefined);
    world.stdin.push(reply(check, {}));
    expect(await calling).toMatchObject(REFUSED);
    expect(requests(world.emitted, "mcp_message")).toHaveLength(0);
  } finally {
    await world.close();
  }
});

test("a call agy makes between turns is asked about once, and goes on under the card the person allowed", async () => {
  const world = await openWorld({ mode: "default" });
  try {
    await endTurn(world);
    askAcpStart(world);
    await waitUntil(() => requests(world.emitted, "can_use_tool").length === 1);
    const [card] = requests(world.emitted, "can_use_tool");
    world.stdin.push(reply(card, { behavior: "allow", updatedInput: INPUT }));
    await waitUntil(() => world.driverAnswer() !== undefined);
    expect(world.driverAnswer()).toEqual({ id: "start-place", decision: "allow" });
    const { forwarded, told } = await forwardCall(world);
    expect(told).toMatchObject({ result: OK_RESULT });
    expect(callMetaOf(forwarded)).toEqual({ "claudecode/toolUseId": toolUseIdOf(card) });
    expect(requests(world.emitted, "can_use_tool")).toHaveLength(1);
    expect(requests(world.emitted, "hook_callback")).toHaveLength(1);
  } finally {
    await world.close();
  }
});

test("a subagent's call still being checked as the turn ends runs once Desktop answers, checked once", async () => {
  const world = await openWorld({ hook: "silent" });
  try {
    askFromSubagent(world, "subagent-call");
    const check = await checkOf(world);
    await endTurn(world);
    expect(world.driverAnswer()).toBeUndefined();
    world.stdin.push(reply(check, {}));
    await waitUntil(() => world.driverAnswer() !== undefined);
    expect(world.driverAnswer()).toEqual({ id: "subagent-call", decision: "allow" });
    const { forwarded, told } = await forwardCall(world);
    expect(told).toMatchObject({ result: OK_RESULT });
    expect(callMetaOf(forwarded)).toEqual({ "claudecode/toolUseId": toolUseIdOf(check) });
    expect(requests(world.emitted, "hook_callback")).toHaveLength(1);
  } finally {
    await world.close();
  }
});

test("a leave a subagent went on without using does not have its next identical call asked about twice", async () => {
  const world = await openWorld({ hook: () => ({}) });
  try {
    askFromSubagent(world, "unused");
    await waitUntil(() => world.driverAnswerCount() === 1);
    world.agy.emit({ kind: "calls_over", subagent: SUBAGENT });
    askFromSubagent(world, "used");
    await waitUntil(() => world.driverAnswerCount() === 2);
    const { forwarded, told } = await forwardCall(world);
    expect(told).toMatchObject({ result: OK_RESULT });
    expect(callMetaOf(forwarded)).toEqual({ "claudecode/toolUseId": "used" });
    expect(requests(world.emitted, "hook_callback")).toHaveLength(2);
  } finally {
    await world.close();
  }
});

test("Desktop's input closing while it checks a call refuses the call, and the session ends", async () => {
  const world = await openWorld({ hook: "silent" });
  const calling = world.call();
  await checkOf(world);
  await world.close();
  expect(await calling).toMatchObject(REFUSED);
  expect(requests(world.emitted, "mcp_message")).toHaveLength(0);
});

test("a hook that does not answer in the time Desktop gave it is dropped, and blocks only where Desktop says so", async () => {
  for (const { onFailure, ended, forwarded } of [
    { onFailure: undefined, ended: { result: OK_RESULT }, forwarded: 1 },
    { onFailure: "block", ended: REFUSED, forwarded: 0 },
  ]) {
    const hook = wireObject([
      ["matcher", START_SESSION],
      ["hookCallbackIds", ["hook_0"]],
      ["timeout", HOOK_TIMEOUT],
      ["onFailure", onFailure],
    ]);
    const world = await openWorld({ hook: "silent", hooks: wireObject([["PreToolUse", [hook]]]) });
    try {
      const calling = world.call();
      const check = await checkOf(world);
      await waitUntil(() => isDropped(world, check));
      if (forwarded === 1) {
        await waitUntil(() => requests(world.emitted, "mcp_message").length === 1);
        completeMcp(world, requests(world.emitted, "mcp_message")[0]);
      }
      expect(await calling, String(onFailure)).toMatchObject(ended);
      expect(requests(world.emitted, "mcp_message")).toHaveLength(forwarded);
    } finally {
      await world.close();
    }
  }
});

test("a refusal without words is told in words", async () => {
  const world = await openWorld({ hook: () => hookDecision("deny", "") });
  try {
    askAcpStart(world);
    await waitUntil(() => world.driverAnswer() !== undefined);
    expect(world.driverAnswer()).toMatchObject({ decision: "refuse", text: expect.stringMatching(WORDS) });
  } finally {
    await world.close();
  }
});

test("a call Desktop could never run is refused before Desktop or the person is asked", async () => {
  const server = "ccd_session_mgmt";
  const world = await openWorld({ servers: [server] });
  try {
    const input = wireObject([
      ["session_id", "seat_1"],
      ["message", "Hello"],
    ]);
    const refused = await world.call(input, { server, tool: "send_message" });
    expect(recordField(refused, "result")?.isError).toBe(true);
    expect(requests(world.emitted, "hook_callback")).toHaveLength(0);
    expect(requests(world.emitted, "can_use_tool")).toHaveLength(0);
  } finally {
    await world.close();
  }
});
