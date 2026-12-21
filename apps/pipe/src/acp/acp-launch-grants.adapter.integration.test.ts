import { expect, test } from "bun:test";
import { controlLine, findControlReply, updateEnvelope } from "./_acp-fake.ts";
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
import { recordField, wireObject } from "./acp-json.policy.ts";
import { START_SESSION } from "./acp-launch-rules.policy.ts";

/*
 * An approval given on a card funds one Desktop call: the one it was given for (`acp-place-grants.service.ts`). Each
 * test approves a launch on `agy`'s own permission card, then shows what a later launch with the same arguments finds
 * waiting; the last two show a second-pass card (`acp-change-approval.service.ts`) that must not retry.
 */

const SETTINGS = { key: "auto_archive_on_pr_close", value: "false" };
const SETTINGS_SERVER = "ccd_settings";
/** A launch that found no approval waiting: Desktop was asked again, on one new card, and nothing was forwarded. */
const ASKED_AGAIN = { ended: { result: { isError: true } }, forwarded: 0, asked: 1 };

/** The person approves `agy`'s card number `index` for exactly the launch it showed; answers its tool-use id. */
async function approveAcpCard(world: ApprovalWorld, index: number): Promise<string> {
  await waitUntil(() => requests(world.emitted, "can_use_tool").length === index + 1);
  const card = requests(world.emitted, "can_use_tool")[index];
  world.stdin.push(reply(card, { behavior: "allow", updatedInput: INPUT }));
  await waitUntil(() => world.acpAnswerCount() === index + 1);
  return toolUseIdOf(card);
}

/** A launch with the same arguments, refused if Desktop is asked about it: how it ended and what it newly reached. */
async function launchAgain(
  world: ApprovalWorld,
): Promise<{ readonly ended: JsonRecord; readonly forwarded: number; readonly asked: number }> {
  const cards = requests(world.emitted, "can_use_tool").length;
  const forwards = requests(world.emitted, "mcp_message").length;
  const calling = world.call();
  await waitUntil(
    () =>
      requests(world.emitted, "can_use_tool").length + requests(world.emitted, "mcp_message").length >
      cards + forwards,
  );
  const forwarded = requests(world.emitted, "mcp_message")[forwards];
  // Either path is released, so a forward that should not have happened cannot hold the fixture open.
  if (forwarded === undefined) {
    world.stdin.push(
      reply(requests(world.emitted, "can_use_tool")[cards], { behavior: "deny", message: "No" }),
    );
  } else {
    completeMcp(world, forwarded);
  }
  return {
    ended: await calling,
    forwarded: requests(world.emitted, "mcp_message").length - forwards,
    asked: requests(world.emitted, "can_use_tool").length - cards,
  };
}

/** `agy` reports the launch's call as failed, and the session has taken that in. */
async function failCall(world: ApprovalWorld): Promise<void> {
  const drawn = world.emitted.length;
  world.agy.emit(
    updateEnvelope({ sessionUpdate: "tool_call_update", toolCallId: "start-place", status: "failed" }),
  );
  await waitUntil(() => world.emitted.length > drawn);
}

/** Desktop changes the model inside the turn; answers how the session replied. */
async function changeModel(world: ApprovalWorld): Promise<unknown> {
  world.stdin.push(
    controlLine("model", { subtype: "set_model", model: "claude-antigravity--gemini-4-argon" }),
  );
  await waitUntil(() => findControlReply(world.emitted, "model") !== undefined);
  return recordField(findControlReply(world.emitted, "model"), "response")?.subtype;
}

/** The launch numbered `index` runs to its end on the approval waiting for it. */
async function launchOnGrant(world: ApprovalWorld, index: number): Promise<JsonRecord> {
  const calling = world.call();
  await waitUntil(() => requests(world.emitted, "mcp_message").length === index + 1);
  completeMcp(world, requests(world.emitted, "mcp_message")[index]);
  return await calling;
}

test("a card of the same name from another server funds no Desktop launch", async () => {
  const world = await openWorld();
  try {
    askAcpStart(world, { server: "ccd.session" });
    await approveAcpCard(world, 0);
    expect(await launchAgain(world)).toMatchObject(ASKED_AGAIN);
  } finally {
    await world.close();
  }
});

test("launches approved one after another each reach Desktop under their own card", async () => {
  const world = await openWorld();
  try {
    askAcpStart(world, { callId: "launch-1" });
    const first = await approveAcpCard(world, 0);
    const ended = [await launchOnGrant(world, 0)];
    askAcpStart(world, { callId: "launch-2" });
    const second = await approveAcpCard(world, 1);
    ended.push(await launchOnGrant(world, 1));
    expect(ended).toMatchObject([{ result: OK_RESULT }, { result: OK_RESULT }]);
    expect(first).not.toBe(second);
    expect(requests(world.emitted, "mcp_message").map(callMetaOf)).toEqual([
      { "claudecode/toolUseId": first },
      { "claudecode/toolUseId": second },
    ]);
    expect(requests(world.emitted, "can_use_tool")).toHaveLength(2);
  } finally {
    await world.close();
  }
});

test("two approvals waiting for the same arguments cannot be told apart, so the launch asks again", async () => {
  const world = await openWorld();
  try {
    askAcpStart(world, { callId: "launch-1" });
    await approveAcpCard(world, 0);
    askAcpStart(world, { callId: "launch-2" });
    await approveAcpCard(world, 1);
    expect(await launchAgain(world)).toMatchObject(ASKED_AGAIN);
  } finally {
    await world.close();
  }
});

test("a call approved twice funds one launch", async () => {
  const world = await openWorld();
  try {
    askAcpStart(world);
    await approveAcpCard(world, 0);
    askAcpStart(world, { requestId: "acp-start-place-again" });
    await approveAcpCard(world, 1);
    expect(await launchOnGrant(world, 0)).toMatchObject({ result: OK_RESULT });
    expect(await launchAgain(world)).toMatchObject(ASKED_AGAIN);
  } finally {
    await world.close();
  }
});

test("an approval that lands after its call already ended funds no launch", async () => {
  const world = await openWorld();
  try {
    askAcpStart(world);
    await waitUntil(() => requests(world.emitted, "can_use_tool").length === 1);
    await failCall(world);
    await approveAcpCard(world, 0);
    expect(await launchAgain(world)).toMatchObject(ASKED_AGAIN);
  } finally {
    await world.close();
  }
});

test("a model change does not reopen a call that ended while its card was open", async () => {
  const world = await openWorld();
  try {
    askAcpStart(world);
    await waitUntil(() => requests(world.emitted, "can_use_tool").length === 1);
    await failCall(world);
    expect(await changeModel(world)).toBe("success");
    await approveAcpCard(world, 0);
    expect(await launchAgain(world)).toMatchObject(ASKED_AGAIN);
  } finally {
    await world.close();
  }
});

test("a model change does not let a call it took the approval from be approved again", async () => {
  const world = await openWorld();
  try {
    askAcpStart(world);
    await approveAcpCard(world, 0);
    expect(await changeModel(world)).toBe("success");
    askAcpStart(world, { requestId: "acp-start-place-again" });
    await approveAcpCard(world, 1);
    expect(await launchAgain(world)).toMatchObject(ASKED_AGAIN);
  } finally {
    await world.close();
  }
});

test("an approved launch whose call ended before reaching Desktop leaves no approval behind", async () => {
  const world = await openWorld();
  try {
    askAcpStart(world);
    await approveAcpCard(world, 0);
    await failCall(world);
    expect(await launchAgain(world)).toMatchObject(ASKED_AGAIN);
  } finally {
    await world.close();
  }
});

test("a model change drops the approval the earlier model was given", async () => {
  const world = await openWorld();
  try {
    askAcpStart(world);
    await approveAcpCard(world, 0);
    expect(await changeModel(world)).toBe("success");
    expect(await launchAgain(world)).toMatchObject(ASKED_AGAIN);
  } finally {
    await world.close();
  }
});

test("a deny rule that arrives while the second-pass card is open refuses the retry", async () => {
  const world = await openWorld();
  try {
    const calling = world.call();
    await waitUntil(() => requests(world.emitted, "can_use_tool").length === 1);
    world.stdin.push(reply(requests(world.emitted, "can_use_tool")[0], { behavior: "allow" }));
    await waitUntil(() => requests(world.emitted, "mcp_message").length === 1);
    refuseMcp(world, requests(world.emitted, "mcp_message")[0]);
    await waitUntil(() => requests(world.emitted, "can_use_tool").length === 2);
    const deny = { subtype: "apply_flag_settings", settings: { permissions: { deny: [START_SESSION] } } };
    world.stdin.push(controlLine("deny", deny));
    await waitUntil(() => findControlReply(world.emitted, "deny") !== undefined);
    world.stdin.push(reply(requests(world.emitted, "can_use_tool")[1], { behavior: "allow" }));
    expect(await calling).toMatchObject({
      result: {
        isError: true,
        content: [{ type: "text", text: "Desktop permissions prohibit starting a session." }],
      },
    });
    expect(requests(world.emitted, "mcp_message")).toHaveLength(1);
  } finally {
    await world.close();
  }
});

test("a caller that hangs up while the second-pass card is open gets no retry", async () => {
  const world = await openWorld(undefined, [SERVER, SETTINGS_SERVER]);
  try {
    const hangUp = new AbortController();
    const ended = world
      .call(SETTINGS, { server: SETTINGS_SERVER, tool: "set_setting", signal: hangUp.signal })
      .then(
        (): string => "answered",
        (error: unknown): string => `hung up: ${String(error)}`,
      );
    await waitUntil(() => requests(world.emitted, "mcp_message").length === 1);
    refuseMcp(world, requests(world.emitted, "mcp_message")[0], APPROVAL_REFUSAL);
    await waitUntil(() => requests(world.emitted, "can_use_tool").length === 1);
    const [card] = requests(world.emitted, "can_use_tool");
    hangUp.abort();
    const withdrawn = wireObject([
      ["type", "control_cancel_request"],
      ["request_id", card?.request_id],
    ]);
    await waitUntil(() => world.emitted.some((line) => Bun.deepEquals(line, withdrawn)));
    // A late allow finds no card, and the status read behind it shows the session took both lines.
    world.stdin.push(reply(card, { behavior: "allow" }));
    world.stdin.push(controlLine("after", { subtype: "mcp_status" }));
    await waitUntil(() => findControlReply(world.emitted, "after") !== undefined);
    expect(await ended).toStartWith("hung up: ");
    expect(requests(world.emitted, "mcp_message")).toHaveLength(1);
  } finally {
    await world.close();
  }
});
