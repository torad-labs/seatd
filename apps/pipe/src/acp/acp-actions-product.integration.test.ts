import { afterAll, expect, test } from "bun:test";
import { agyFixtureRootOf } from "../adapters/agy-state/_agy-state-fixture.ts";
import { agysIn, messagesGivenIn } from "./_acp-fake-agy-control.adapter.ts";
import { endSuite } from "./_acp-job-probe.adapter.ts";
import {
  answer,
  control,
  controlReply,
  held,
  inSession,
  requestControl,
  type Session,
  userLine,
} from "./_acp-stop-scene.ts";
import { promptsOf, toolDone, toolInFlight } from "./_acp-stop-session-scene.ts";
import type { JsonRecord } from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField, wireObject } from "./acp-json.policy.ts";

afterAll(endSuite);

function steer(session: Session, id: string, text: string): void {
  session.world.send({ ...userLine(text), uuid: id, priority: "next" });
}

function actionOptions(subtype: string): JsonRecord {
  if (subtype === "update_queued_message") {
    return { priority: "now" };
  }
  return {};
}

async function action(session: Session, uuid: string, subtype: string): Promise<JsonRecord | undefined> {
  const request = wireObject([
    ["subtype", subtype],
    ["message_uuid", uuid],
  ]);
  const frame = await control(session, { ...request, ...actionOptions(subtype) });
  return recordField(recordField(frame, "response"), "response");
}

test("withdrawal before the hook leaves an identical steer and the same worker running", async () => {
  await inSession(async (session) => {
    const owner = (await session.world.agy()).pid;
    const step = await toolInFlight(session, "read-notes");
    const first = crypto.randomUUID();
    const next = crypto.randomUUID();
    const text = "Check the other file";
    steer(session, first, text);
    steer(session, next, text);
    await control(session, { subtype: "get_settings" });
    expect(await action(session, first, "cancel_async_message")).toMatchObject({ cancelled: true });
    expect(await action(session, first, "cancel_async_message")).toMatchObject({ cancelled: false });
    await toolDone(session, step);
    await held(session, text);
    expect(await action(session, next, "cancel_async_message")).toMatchObject({ cancelled: false });
    expect((await promptsOf(session)).filter((prompt) => prompt.includes(text))).toEqual([text]);
    await answer(session, "Done");
    expect((await session.world.agy()).pid).toBe(owner);
    expect(await session.world.close()).toBe(0);
  });
});

test("an inbox steer can be taken back before the next model call and sent now exactly once", async () => {
  await inSession(async (session) => {
    const uuid = crypto.randomUUID();
    const text = "Use the updated draft";
    const message = { ...userLine(text), seatdInbox: true };
    session.world.send({ ...message, priority: "next", uuid });
    await control(session, { subtype: "get_settings" });
    expect(await action(session, uuid, "cancel_async_message")).toMatchObject({ cancelled: true });
    expect(await action(session, uuid, "cancel_async_message")).toMatchObject({ cancelled: false });
    session.world.send({ ...message, priority: "now", uuid: crypto.randomUUID() });
    // The old turn never reaches a hook. The priority message must still be read.
    await held(session, text);
    await answer(session, "Finished");
    expect((await promptsOf(session)).filter((prompt) => prompt.includes(text))).toEqual([text]);
    expect(await session.world.close()).toBe(0);
  });
});

test("Send Now reclaims an unsent steer once in the same conversation without waiting for a tool", async () => {
  await inSession(async (session) => {
    const [first] = await messagesGivenIn(session.world.root);
    await toolInFlight(session, "before-change");
    const urgent = crypto.randomUUID();
    steer(session, urgent, "Change course");
    await control(session, { subtype: "get_settings" });
    expect(await action(session, urgent, "update_queued_message")).toMatchObject({ outcome: "applied" });
    await held(session, "Change course");
    expect(await action(session, urgent, "update_queued_message")).toMatchObject({ outcome: "too_late" });
    expect((await promptsOf(session)).filter((prompt) => prompt.includes("Change course"))).toHaveLength(1);
    const given = await messagesGivenIn(session.world.root);
    expect(given.at(-1)?.conversation).toBe(first?.conversation);
    await answer(session, "Changed course");
    expect(await session.world.close()).toBe(0);
  });
});

test("cancelling a deferred folder addition leaves the current owner and the next turn untouched", async () => {
  await inSession(async (session) => {
    const owner = (await session.world.agy()).pid;
    const folder = `${session.world.root}/jobs`;
    session.changePick = "Keep";
    const reply = await control(
      session,
      wireObject([
        ["subtype", "add_directory"],
        ["mount_path", folder],
      ]),
    );
    expect(recordField(reply, "response")?.error).toContain("cancelled");
    await answer(session, "Finished");
    const rules = await control(session, { subtype: "list_permission_rules" });
    expect(JSON.stringify(rules)).not.toContain(folder);
    expect((await session.world.agy()).pid).toBe(owner);
    expect(await session.world.close()).toBe(0);
  });
});

async function nativeStatus(session: Session): Promise<unknown> {
  const frame = await control(session, { subtype: "mcp_status" });
  const body = recordField(recordField(frame, "response"), "response");
  return arrayField(body, "mcpServers")
    .filter(isJsonRecord)
    .find((row) => row.name === "qown");
}

test("native Reconnect rejects a shared catalog refresh as proof of this owner", async () => {
  await inSession(async (session) => {
    await answer(session, "Ready");
    const { world } = session;
    const original = (await world.agy()).pid;
    const home = agyFixtureRootOf(`${world.root}/home`);
    const catalog = `${home}/antigravity-cli/mcp/qown/list.json`;
    await Bun.write(
      `${home}/config/mcp_config.json`,
      JSON.stringify({ mcpServers: { qown: { command: "qown" } } }),
    );
    await Bun.write(catalog, "{}");
    const reply = await control(session, { subtype: "mcp_reconnect", serverName: "qown" });
    expect(recordField(reply, "response")?.response).toMatchObject({ status: "pending" });
    await world.until({
      what: "the new Gemini owner",
      settled: async () => (await world.agy()).pid !== original,
    });
    expect(await nativeStatus(session)).toMatchObject({ status: "pending" });
    await Bun.write(catalog, '{"name":"list"}');
    await world.until({
      what: "the new owner to show the shared listing as unverified",
      settled: async () => JSON.stringify(await nativeStatus(session)).includes("shared catalog"),
    });
    expect(await nativeStatus(session)).toMatchObject({ status: "pending" });
    expect((await agysIn(world.root)).filter((agent) => agent.pid === original)).toHaveLength(0);
    expect(await session.world.close()).toBe(0);
  });
});

test("a server turned off and on while its Reconnect waits for the turn is watched from the new owner's start", async () => {
  await inSession(async (session) => {
    const { world } = session;
    const original = (await world.agy()).pid;
    const home = agyFixtureRootOf(`${world.root}/home`);
    await Bun.write(
      `${home}/config/mcp_config.json`,
      JSON.stringify({ mcpServers: { qown: { command: "qown" } } }),
    );
    session.changePick = "Wait";
    const reconnect = requestControl(session, { subtype: "mcp_reconnect", serverName: "qown" });
    await control(session, { subtype: "mcp_toggle", serverName: "qown", enabled: false });
    await control(session, { subtype: "mcp_toggle", serverName: "qown", enabled: true });
    await answer(session, "Ready");
    expect(recordField(await controlReply(session, reconnect), "response")?.response).toMatchObject({
      status: "pending",
    });
    await world.until({
      what: "the new Gemini owner",
      settled: async () => (await world.agy()).pid !== original,
    });
    // Only a watch that knows when the new owner started takes a listing written after it.
    await Bun.write(`${home}/antigravity-cli/mcp/qown/list.json`, '{"name":"list"}');
    await world.until({
      what: "the listing to count for the new owner",
      settled: async () => JSON.stringify(await nativeStatus(session)).includes("shared catalog"),
    });
    expect(await session.world.close()).toBe(0);
  });
});
