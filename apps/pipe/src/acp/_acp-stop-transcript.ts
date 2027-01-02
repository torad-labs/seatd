import type { Session } from "./_acp-stop-scene.ts";
import type { JsonRecord } from "./acp.types.ts";
import { parseJsonRecordLine, recordField, stringField } from "./acp-json.policy.ts";

/*
 * The Claude transcript of a session in the product check (`_acp-stop-scene.ts`): what Desktop draws again when it
 * opens the session, read from the files the launcher wrote.
 */

const TRANSCRIPTS: Bun.Glob = new Bun.Glob("**/projects/*/*.jsonl");

/** Every line of the Claude transcripts under the session's tree. */
async function transcriptOf(session: Session): Promise<readonly JsonRecord[]> {
  const lines: JsonRecord[] = [];
  for await (const path of TRANSCRIPTS.scan({ cwd: session.world.root, dot: true, absolute: true })) {
    const text = await Bun.file(path).text();
    for (const raw of text.split("\n")) {
      const line = parseJsonRecordLine(raw);
      if (line !== undefined) {
        lines.push(line);
      }
    }
  }
  return lines;
}

/** How many of the lines are a message of the person's with exactly `words`: what Desktop draws as their bubble. */
function timesSaid(lines: readonly JsonRecord[], words: string): number {
  return lines.filter((line) => line.type === "user" && recordField(line, "message")?.content === words)
    .length;
}

/** What the lines say became of the message `uuid` in Desktop's queue, in order: `enqueue`, `dequeue`, `remove`. */
function queueMarksOf(lines: readonly JsonRecord[], uuid: string): readonly string[] {
  return lines
    .filter((line) => line.type === "queue-operation" && line.commandUuid === uuid)
    .map((line) => stringField(line, "operation") ?? "");
}

export { queueMarksOf, timesSaid, transcriptOf };
