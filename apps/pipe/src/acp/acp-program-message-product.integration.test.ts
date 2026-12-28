import { afterAll, expect, test } from "bun:test";
import { endSuite } from "./_acp-job-probe.adapter.ts";
import { answer, closeSession, held, inSession, type Session } from "./_acp-stop-scene.ts";
import type { JsonRecord } from "./acp.types.ts";
import { parseJsonRecordLine } from "./acp-json.policy.ts";

afterAll(endSuite);

/*
 * A message no person wrote, as the daemon hands one from the seat's inbox (a Rig notice of a finished job), through
 * the packaged launcher to Gemini. Claude Desktop does not draw it while the session runs, and it reads the session's
 * Claude transcript when the session is opened again or forked: what the transcript says of the message decides
 * whether it comes back as words the person typed.
 */

const NOTICE = "[rig] work w_1 (build) succeeded on box (exit 0)";
/** What the person sent the session through the seat's inbox, from another client of seatd. */
const SENT = "And check the docs build too.";
const TRANSCRIPTS = new Bun.Glob("**/projects/*/*.jsonl");

/** Every user line of the Claude transcripts under the session's tree. */
async function userLinesOf(session: Session): Promise<readonly JsonRecord[]> {
  const lines: JsonRecord[] = [];
  for await (const path of TRANSCRIPTS.scan({ cwd: session.world.root, dot: true, absolute: true })) {
    const text = await Bun.file(path).text();
    for (const raw of text.split("\n")) {
      const line = parseJsonRecordLine(raw);
      if (line?.type === "user") {
        lines.push(line);
      }
    }
  }
  return lines;
}

test("a program's notice is recorded as nobody's, and the person's own messages, typed or sent by the seat inbox, as theirs", async () => {
  await inSession(async (session) => {
    await answer(session, "Started");
    const uuid = crypto.randomUUID();
    session.world.send({
      type: "user",
      uuid,
      seatdInbox: true,
      isSynthetic: true,
      message: { role: "user", content: NOTICE },
    });
    await held(session, NOTICE);
    await answer(session, "Noted");
    const sent = crypto.randomUUID();
    session.world.send({
      type: "user",
      uuid: sent,
      seatdInbox: true,
      message: { role: "user", content: SENT },
    });
    await held(session, SENT);
    await answer(session, "Seen");
    expect(await closeSession(session)).toBe(0);

    const shown = session.world.frames.find((frame) => frame.type === "user" && frame.uuid === uuid);
    expect(shown).toMatchObject({ isSynthetic: true });
    const recorded = await userLinesOf(session);
    expect(recorded.find((line) => line.uuid === uuid)).toMatchObject({
      isMeta: true,
      origin: { kind: "unclassified" },
    });
    // Desktop counts a message as the person's own turn when it has no `origin`, as the typed one and the frame of
    // the sent one have none, or when its origin is of the kind `human` and it came through the SDK, as the sent
    // one's row says with what seatd notes of its inbox.
    const typed = recorded.find((line) => JSON.stringify(line.message).includes("Start the work."));
    const sentRow = recorded.find((line) => line.uuid === sent);
    const sentFrame = session.world.frames.find((frame) => frame.type === "user" && frame.uuid === sent);
    expect(typed).toMatchObject({ type: "user" });
    expect(sentFrame).toMatchObject({ type: "user", isReplay: true });
    expect(sentRow).toMatchObject({
      type: "user",
      promptSource: "sdk",
      origin: { kind: "human", seatdInbox: true },
    });
    expect(sentRow).not.toHaveProperty("seatd");
    // The sent one's line names no author, so its frame names none; the typed one keeps what its line said.
    expect(sentFrame).not.toHaveProperty("origin");
    expect(typed).not.toHaveProperty("promptSource");
    for (const line of [typed, sentFrame, sentRow]) {
      expect(line).not.toHaveProperty("isMeta");
    }
  });
});
