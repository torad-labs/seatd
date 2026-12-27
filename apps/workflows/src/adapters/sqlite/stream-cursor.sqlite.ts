import type { StreamCursorRecord } from "../../run/stream-observer.types.ts";
import type { WorkflowStore } from "./workflows.sqlite.ts";

function readCursor(
  db: WorkflowStore["db"],
  { run, capId }: { run: string; capId: string },
): StreamCursorRecord | undefined {
  const row = db
    .query<{ source: string; watch: string | null; cursor: number }, [string, string]>(
      "SELECT source, watch, cursor FROM endpoint_stream_cursors WHERE run=? AND cap_id=?",
    )
    .get(run, capId);
  if (row === null) {
    return undefined;
  }
  return {
    run,
    capId,
    source: row.source,
    ...(row.watch !== null && { watch: row.watch }),
    cursor: row.cursor,
  };
}

function writeCursor(db: WorkflowStore["db"], record: StreamCursorRecord): void {
  for (const id of record.channelReadIds ?? []) {
    db.run("DELETE FROM endpoint_channel_reads WHERE id=?", [id]);
  }
  db.run(
    `INSERT INTO endpoint_stream_cursors(run, cap_id, source, watch, cursor)
       VALUES(?,?,?,?,?)
       ON CONFLICT(run, cap_id) DO UPDATE SET source=excluded.source, watch=excluded.watch, cursor=excluded.cursor`,
    [record.run, record.capId, record.source, record.watch ?? null, record.cursor],
  );
}

export { readCursor, writeCursor };
