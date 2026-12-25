import { expect, test } from "bun:test";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import {
  answerDrain,
  BRIEF,
  GEMINI,
  INITIALIZE,
  initOf,
  inputOf,
  launchArgsOn,
  OLD_ID,
  onSession,
  resultOf,
  typed,
} from "./_pipe-clear-scene.ts";
import { until } from "./_pipe-scene.ts";
import type { StandIn } from "./_pipe-stand-in.ts";
import { replayedLinesMatch } from "./_pipe-switch-scene.ts";

/*
 * A line seatd puts in, such as another session's message, while a clear typed on a translated session waits for the
 * running turn (32-pipe-seats.md section 2.1). It cannot go to the program before the clear, and the launcher cannot
 * keep it: seatd hands a seat one line at a time and hands it nothing else, a question's answer or a model change
 * among them, until the launcher says what became of the line. So the launcher hands it back unwritten, saying why,
 * and goes on asking; seatd keeps a message and offers it again, and once the clear has run it goes to the new conversation. It is
 * never read as a clear, whatever its words, so another session cannot clear this one.
 */

const SECOND = 2;
const PAUSE_FOR_LINE_MS = 30;
const PEER_UUID = "0d1e2f30-0000-4000-8000-0000000000e1";

function offerLine(daemon: StandIn, id: string, line: string): void {
  daemon.offer({ ok: true, result: { id, line } });
}

/** The launcher's asks that said the line `id` was written, or handed it back unwritten. */
function saidOf(daemon: StandIn, id: string, word: "written" | "unwritten"): readonly JsonObject[] {
  return daemon.sent("pipeInput").filter((args) => args[word] === id);
}

test("a line seatd puts in while a /clear waits is handed back unwritten, and the launcher goes on asking for lines", async () => {
  await onSession(
    launchArgsOn(GEMINI),
    async ({ daemon, host, running, first }) => {
      first?.say(initOf(OLD_ID, GEMINI));
      await until(() => inputOf(first).includes("Run the brief"), "the turn's message");
      await until(() => daemon.sent("pipeInput").length === 1, "asking seatd for lines");
      host.send(`${typed("/clear", '"priority":"next",')}\n`);
      await Bun.sleep(PAUSE_FOR_LINE_MS);
      // Another session's message whose words are a clear, as seatd would put one in.
      const peerLine = typed("/clear", "", PEER_UUID);

      offerLine(daemon, "41", peerLine);
      await until(() => saidOf(daemon, "41", "unwritten").length === 1, "the line handed back");
      expect(JSON.stringify(saidOf(daemon, "41", "unwritten"))).toContain("clear");
      offerLine(daemon, "42", peerLine);
      await until(
        () => saidOf(daemon, "42", "unwritten").length === 1,
        "the next line asked for and handed back",
      );
      expect(inputOf(first)).not.toContain(PEER_UUID);

      first?.say(resultOf(OLD_ID));
      await answerDrain(first);
      await until(() => host.started.length === SECOND, "cleared after the turn's result");
      const [, fresh] = host.started;
      offerLine(daemon, "43", peerLine);
      await until(
        () => inputOf(fresh).includes(PEER_UUID),
        "the line sent again reached the new conversation",
      );
      expect(replayedLinesMatch(inputOf(fresh), INITIALIZE, [peerLine])).toBe(true);
      await until(() => saidOf(daemon, "43", "written").length === 1, "seatd told the line was written");
      await Bun.sleep(PAUSE_FOR_LINE_MS);
      expect(host.started.length).toBe(SECOND);
      expect(inputOf(first)).not.toContain(PEER_UUID);
      // A clear ends the conversation, so seatd is not told to keep what it holds for the program before it.
      expect(daemon.reports().filter((event) => event.kind === "replacing")).toEqual([{ kind: "replacing" }]);
      fresh?.end({ code: 0, signal: undefined });
      expect(await running).toBe(0);
    },
    { firstLines: [BRIEF], hasSeatdLines: true },
  );
});
