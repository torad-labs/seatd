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

test("a program's notice is recorded as Claude Code records one, and the person's own message is not", async () => {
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
    expect(await closeSession(session)).toBe(0);

    const shown = session.world.frames.find((frame) => frame.type === "user" && frame.uuid === uuid);
    expect(shown).toMatchObject({ isSynthetic: true });
    const recorded = await userLinesOf(session);
    expect(recorded.find((line) => line.uuid === uuid)).toMatchObject({
      isMeta: true,
      origin: { kind: "unclassified" },
    });
    const typed = recorded.find((line) => JSON.stringify(line.message).includes("Start the work."));
    expect(typed).toMatchObject({ type: "user" });
    expect(typed).not.toHaveProperty("isMeta");
  });
});
