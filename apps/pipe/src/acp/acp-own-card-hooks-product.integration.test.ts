import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { endSuite } from "./_acp-job-probe.adapter.ts";
import { gone, startJob } from "./_acp-stop-commands.ts";
import { isSuccess, unmadeIn } from "./_acp-stop-frames.ts";
import { notingCommand } from "./_acp-stop-jobs.ts";
import {
  answer,
  closeSession,
  controlReply,
  inSession,
  requestControl,
  type Session,
  stop,
  userLine,
} from "./_acp-stop-scene.ts";
import type { JsonRecord } from "./acp.types.ts";
import {
  arrayField,
  isJsonRecord,
  parseJsonRecordLine,
  recordField,
  stringField,
  wireObject,
} from "./acp-json.policy.ts";

/*
 * The translator's own cards, as the person's hooks hear of them. A question of `agy`'s reaches the `PreToolUse` hooks
 * as an `AskUserQuestion` call, which is how a board elsewhere (a phone's) shows it and answers it. A card the
 * translator asks itself, as the one for a change of model that waits, is no call of `agy`'s and leaves no transcript
 * row, so the hooks are told of it the same way, and a hook that holds on for an answer is told to stop when the card
 * closes: answered at the desk, it is not left open elsewhere.
 */

const TEST_TIMEOUT_MS = 180_000;
const OTHER_MODEL = "claude-antigravity--gem-4-argon";
const BOARDS: Bun.Glob = new Bun.Glob("home/held/*.asked");

/**
 * A board that holds a question, as the person's hook: it notes what it was told, holds on, and notes that it was told
 * to stop. The first card of a change is answered here the moment it is shown, sooner than a board can be up, so the
 * scenario asks of the card that stays.
 */
const BOARD = [
  "#!/bin/sh",
  'held="$HOME/held"',
  'mkdir -p "$held"',
  'cat > "$held/$$.asked"',
  "trap ': > \"$held/$$.stopped\"; exit 0' TERM",
  "while :; do sleep 0.05; done",
  "",
].join("\n");

/** The person's settings, as Claude Code reads them: the board is told of every question, and holds on. */
const HELD_BY_BOARD = {
  matcher: "AskUserQuestion",
  hooks: [{ type: "command", command: 'exec sh "$HOME/board.sh"', timeout: 600, async: true }],
};
const SETTINGS = JSON.stringify({ hooks: wireObject([["PreToolUse", [HELD_BY_BOARD]]]) });

setDefaultTimeout(TEST_TIMEOUT_MS);
afterAll(endSuite);

/** A question a board was told of, and whether that board was told to stop since. */
interface Held {
  readonly tool: string;
  readonly questions: readonly string[];
  readonly isStopped: boolean;
}

/** The question the board of the card `call` was told of, once it has noted it. */
async function heldFor(session: Session, call: string): Promise<Held | undefined> {
  for await (const path of BOARDS.scan({ cwd: session.world.root, absolute: true })) {
    const told = parseJsonRecordLine(await Bun.file(path).text());
    if (told !== undefined && stringField(told, "tool_use_id") === call) {
      return {
        tool: stringField(told, "tool_name") ?? "",
        questions: arrayField(recordField(told, "tool_input"), "questions")
          .filter(isJsonRecord)
          .map((asked) => stringField(asked, "question") ?? ""),
        isStopped: await Bun.file(path.replace(".asked", ".stopped")).exists(),
      };
    }
  }
  return undefined;
}

/** The calls Desktop was sent a card for, in order. */
function cardCalls(frames: readonly JsonRecord[]): readonly string[] {
  return frames.flatMap((frame) => {
    const request = recordField(frame, "request");
    if (frame.type !== "control_request" || request?.subtype !== "can_use_tool") {
      return [];
    }
    return [stringField(request, "tool_use_id") ?? ""];
  });
}

test("the card for a change that waits is told to the question hooks as it opens, and its hook is told to stop when it closes", async () => {
  await inSession(
    async (session) => {
      const left = await startJob(session, { name: "left", command: notingCommand(session.world) });
      await answer(session, "It is running.");
      const before = cardCalls(session.world.frames).length;

      // The person picks another model and chooses Wait: the first card closes at once, and the card that stays opens.
      session.changePick = "Wait";
      const modelRequest = requestControl(session, { subtype: "set_model", model: OTHER_MODEL });
      await session.world.until({
        what: "the card that stays",
        settled: () => cardCalls(session.world.frames).length === before + 2,
      });
      const stays = cardCalls(session.world.frames).at(-1) ?? "";
      await session.world.until({
        what: "its board told of it",
        settled: async () => (await heldFor(session, stays)) !== undefined,
      });
      const held = await heldFor(session, stays);
      expect(held?.tool).toBe("AskUserQuestion");
      expect(held?.questions.join(" ")).toContain("model ");
      // The card is still open at the desk, so its board holds on.
      expect(held?.isStopped).toBe(false);

      // Answered at the desk, by the person's own words: the card closes, and its board is told so.
      session.world.send(userLine("Keep current settings"));
      expect(isSuccess(await controlReply(session, modelRequest))).toBe(false);
      await session.world.until({
        what: "the board told to stop",
        settled: async () => (await heldFor(session, stays))?.isStopped === true,
      });

      expect(unmadeIn(await stop(session, left.row))).toBe("");
      await gone(session, left.job);
      expect(await closeSession(session)).toBe(0);
    },
    { home: { ".claude/settings.json": SETTINGS, "board.sh": BOARD } },
  );
});
