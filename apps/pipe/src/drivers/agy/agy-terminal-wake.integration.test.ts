import { expect, test } from "bun:test";
import { user } from "../../translators/_desktop-cases.ts";
import { encodeDesktop } from "../../translators/desktop-wire.policy.ts";
import { liveEditor, paste, queue, scene } from "./_ownership-scene.adapter.ts";

/*
 * What Desktop sends a chat that the person did not type: a note from a session it started, a message from another
 * session, a loop or a finished task waking it. Each reaches AGY as a line in its editor, whatever priority Desktop
 * gives it: AGY starts on a line typed while it is idle and queues one typed while it answers, so AGY, not seatd,
 * decides when each runs.
 */

const PEER = { kind: "peer" };
const AUTO = { kind: "auto-continuation" };

test("a message Desktop sends for later, or on another session's behalf, is typed into AGY like the person's own", async () => {
  const s = scene();
  try {
    const editor = liveEditor(s);
    const texts = ["first", "for later", "from a peer", "a child session finished", "the loop comes round"];
    const inputs = [
      user(crypto.randomUUID(), "first"),
      user(crypto.randomUUID(), "for later", "later"),
      { ...user(crypto.randomUUID(), "from a peer", "later"), origin: PEER },
      { ...user(crypto.randomUUID(), "a child session finished", "next"), origin: AUTO },
      { ...user(crypto.randomUUID(), "the loop comes round", "later"), origin: AUTO },
    ];
    expect(await Promise.all(queue(s, editor.live, inputs))).toEqual(texts.map(() => "transferring"));
    expect(s.writes).toEqual(texts.map((text) => `${paste(text)}\r`));
  } finally {
    await s.close();
  }
});

test("a message another session sends to cut into AGY's answer is not typed", async () => {
  const s = scene();
  try {
    const editor = liveEditor(s);
    editor.live([]);
    const cutting = { ...user(crypto.randomUUID(), "stop what you are doing", "now"), origin: PEER };
    expect(await s.bound.read(encodeDesktop(cutting))).not.toBe("transferring");
    expect(s.writes).toEqual([]);
  } finally {
    await s.close();
  }
});
