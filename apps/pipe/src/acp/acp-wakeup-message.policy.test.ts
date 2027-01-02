import { expect, test } from "bun:test";
import { parseWakeupStepsFromChunk } from "./acp-wakeup.policy.ts";

/*
 * What one `[Message]` of `agy`'s reports, and of which name: a task's end is its own banner sent by itself, any other
 * word of a task's is progress, a conversation's message is its report, and a message whose names bind it to no one
 * reports nothing. Wording the bridge does not know is never an end.
 */

/** A subagent that ended with no message of its own. */
const SILENT = "865e8c5e-0fb4-4da6-80f8-f1f6b772142d";

test("a silent subagent's row is told what it said last, without the tags agy wraps a message in", () => {
  const content = [
    "<SYSTEM_MESSAGE>",
    `[Message] sender=system content=Subagent ${SILENT} has gone idle. This was the subagent's most recent response: Done.`,
    "</SYSTEM_MESSAGE>",
  ].join("\n");
  const [step] = parseWakeupStepsFromChunk(JSON.stringify({ type: "SYSTEM_MESSAGE", content }));
  expect(step).toMatchObject({ sender: SILENT, summary: "Done." });
});
