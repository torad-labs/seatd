import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { agysIn } from "./_acp-fake-agy-control.adapter.ts";
import { endSuite } from "./_acp-job-probe.adapter.ts";
import {
  answer,
  closeSession,
  control,
  held,
  heldPromptsOf,
  inSession,
  type Session,
  say,
  turnEnd,
} from "./_acp-stop-scene.ts";
import type { JsonRecord } from "./acp.types.ts";
import { recordField, stringField, wireObject } from "./acp-json.policy.ts";

/*
 * A Gemini session in Claude Desktop served by the `desktop` translator over agy's own adapter: the packaged launcher,
 * the bridge it starts, the record between them and a stand-in `agy`. What each part makes of the next is tested
 * beside it; this is that they work together, as processes, in the order and with the waits of a real session.
 */

const TEST_TIMEOUT_MS = 60_000;
/** Where `agy` finds a picture the person sent, as its message says. */
const PICTURE_PATH = /\/\S+\.jpe?g/u;
const TRANSLATED = { isTranslated: true };

setDefaultTimeout(TEST_TIMEOUT_MS);
afterAll(endSuite);

function deltaIn(frame: JsonRecord): string {
  return stringField(recordField(recordField(frame, "event"), "delta"), "text") ?? "";
}

/** What Desktop was streamed of the model's text. */
function streamed(session: Session): string {
  return session.world.frames.map(deltaIn).join("");
}

function results(session: Session): readonly JsonRecord[] {
  return session.world.frames.filter((frame) => frame.type === "result");
}

test("a message is streamed, answered and followed by another, and Desktop's Stop ends that one", async () => {
  await inSession(async (session) => {
    const status = await control(session, { subtype: "mcp_status" });
    await answer(session, "On it.");
    expect(status).toMatchObject({
      response: { subtype: "success", response: { mcpServers: expect.any(Array) } },
    });
    expect(streamed(session)).toBe("On it.");
    expect(results(session)).toMatchObject([{ subtype: "success", result: "On it." }]);

    const owner = (await session.world.agy()).pid;
    await say(session, "Keep going.");
    await (await session.world.agy()).cue({ cue: "say", text: "Still at it" });
    await session.world.until({
      what: "the text on screen",
      settled: () => streamed(session).endsWith("Still at it"),
    });
    expect(await control(session, { subtype: "interrupt" })).toMatchObject({
      response: { subtype: "success" },
    });
    await turnEnd(session, 1);
    expect(results(session).at(-1)).toMatchObject({
      subtype: "error_during_execution",
      errors: ["[ede_diagnostic] interrupted"],
    });
    expect((await agysIn(session.world.root)).map(({ pid }) => pid)).toEqual([owner]);
    expect(await closeSession(session)).toBe(0);
  }, TRANSLATED);
});

test("a broken image leaves the text and the next picture intact across process boundaries", async () => {
  await inSession(async (session) => {
    await answer(session, "Ready.");
    const base64Groups = 24_000;
    const picture = "AQID".repeat(base64Groups);
    const source = wireObject([
      ["type", "base64"],
      ["media_type", "image/jpeg"],
      ["data", picture],
    ]);
    const text = "Describe this picture.";
    const content = [
      { type: "text", text },
      { type: "image", source: { type: "base64", data: "!!!!" } },
      { type: "image", source },
    ];
    session.world.send({ type: "user", uuid: crypto.randomUUID(), message: { role: "user", content } });
    await held(session, text);
    const [message = ""] = await heldPromptsOf(session);
    const [saved = ""] = PICTURE_PATH.exec(message) ?? [];
    expect(message).toContain("could not be given it");
    expect(JSON.stringify(session.world.frames)).toContain("Attachment 1 could not be decoded");
    expect((await Bun.file(saved).bytes()).toBase64()).toBe(picture);
    await answer(session, "A picture.");
    expect(await closeSession(session)).toBe(0);
  }, TRANSLATED);
});

test("a change agy cannot make is refused in its own words, and one it can make is in force", async () => {
  await inSession(async (session) => {
    await answer(session, "Ready.");
    const refused = await control(session, { subtype: "set_model", model: "no-such-model" });
    expect(recordField(refused, "response")).toMatchObject({
      subtype: "error",
      error: expect.stringContaining("no-such-model"),
    });
    await control(session, { subtype: "set_model", model: "claude-antigravity--gem-4-argon" });
    const settings = await control(session, { subtype: "get_settings" });
    expect(recordField(settings, "response")).toMatchObject({
      response: { applied: { model: "claude-antigravity--gem-4-argon" } },
    });
    expect(await closeSession(session)).toBe(0);
  }, TRANSLATED);
});
