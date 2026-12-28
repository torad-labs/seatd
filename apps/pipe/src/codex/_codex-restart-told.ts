import type { JsonRecord } from "../acp/acp.types.ts";
import { parseJsonRecordLine, stringField } from "../acp/acp-json.policy.ts";
import type { RestartWorld } from "./_codex-restart-world.ts";

/* What a restart world's session told Desktop and wrote down (`codex-restart-end.service.test.ts`). */

/** What the person was told of the background row `id` after it was shown. */
function toldOf(world: RestartWorld, id: string): readonly JsonRecord[] {
  return world.emitted.filter(
    (line) =>
      line.task_id === id && (line.subtype === "task_notification" || line.subtype === "task_progress"),
  );
}

function rowsLeft(world: RestartWorld): unknown {
  return world.emitted.findLast((line) => line.subtype === "background_tasks_changed")?.tasks;
}

function warningsOf(world: RestartWorld): readonly (string | undefined)[] {
  return world.emitted
    .filter((line) => line.subtype === "informational" && line.level === "warning")
    .map((line) => stringField(line, "content"));
}

/** The ids of the commands the first Codex still ran when it was let go. */
function outlivingFirst(world: RestartWorld): readonly string[] {
  return [...(world.started[0]?.commands.values() ?? [])].map(({ id }) => id);
}

/** The transcript rows one drawer wrote from the row `first` on: that row, and every row chained to it. */
function rowsFrom(world: RestartWorld, first: string): readonly string[] {
  const rows = [first];
  for (const line of world.transcript) {
    const row = parseJsonRecordLine(line);
    if (rows.includes(stringField(row, "parentUuid") ?? "")) {
      rows.push(stringField(row, "uuid") ?? "");
    }
  }
  return rows;
}

export { outlivingFirst, rowsFrom, rowsLeft, toldOf, warningsOf };
