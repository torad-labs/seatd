import { parsedRecord, type SessionHarness } from "./_acp-fake.ts";
import type { JsonRecord } from "./acp.types.ts";
import { stringField } from "./acp-json.policy.ts";

/*
 * What Desktop was shown in a steered-message read scene (`_acp-steer-read-scene.ts`): the echoes that tell it a
 * message was taken in, the results, and the queue records its transcript keeps.
 */

/** A scene's harness, whose lines these read. */
interface Shown {
  readonly harness: SessionHarness;
}

/** What Desktop was sent, each line reduced to what these tests follow: echoes, results and session states. */
function shownOf(scene: Shown): readonly string[] {
  return scene.harness.emitted.flatMap((line): string[] => {
    if (line.type === "user" && line.isReplay === true) {
      return [`echo ${stringField(line, "uuid")}`];
    }
    if (line.type === "result") {
      return [
        `result ${stringField(line, "user_message_uuid")} ${stringField(line, "stop_reason") ?? "error"}`,
      ];
    }
    return [];
  });
}

/**
 * The echoes and the warnings Desktop was sent, in order: `echo <uuid>` for a message shown as the person's own, and
 * the words of each warning line under it.
 */
function echoesAndWarningsOf(scene: Shown): readonly string[] {
  return scene.harness.emitted.flatMap((line): string[] => {
    if (line.type === "user" && line.isReplay === true) {
      return [`echo ${stringField(line, "uuid")}`];
    }
    if (line.type === "system" && line.subtype === "informational" && line.level === "warning") {
      return [stringField(line, "content") ?? ""];
    }
    return [];
  });
}

function queueRecordsOf(scene: Shown): readonly string[] {
  return scene.harness.transcriptLines
    .map((line) => parsedRecord(line))
    .filter((line): line is JsonRecord => line?.type === "queue-operation")
    .map((line) => `${stringField(line, "operation")} ${stringField(line, "commandUuid")}`);
}

export { echoesAndWarningsOf, queueRecordsOf, shownOf };
