import { controlLine, findControlReply, type LineStream } from "./_acp-fake.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField, stringField } from "./acp-json.policy.ts";

// What Desktop asks of a running session, and reads in its answer.

/** A session as Desktop holds it: the lines it is given, and what it was told. */
interface DesktopSide {
  readonly stdin: Pick<LineStream, "push">;
  readonly emitted: readonly JsonRecord[];
}

/** Desktop asks `request` under `id`: the session's answer, once it gave it. */
async function askSession(
  { stdin, emitted }: DesktopSide,
  id: string,
  request: JsonRecord,
): Promise<JsonRecord | undefined> {
  stdin.push(controlLine(id, request));
  await waitUntil(() => findControlReply(emitted, id) !== undefined, `the answer to ${id}`);
  return recordField(findControlReply(emitted, id), "response");
}

/** Connectors' rows, as Desktop asks for them under `id`. */
async function connectorRows(session: DesktopSide, id: string): Promise<readonly JsonRecord[]> {
  const answer = await askSession(session, id, { subtype: "mcp_status" });
  return arrayField(recordField(answer, "response"), "mcpServers").filter(isJsonRecord);
}

/** The Connectors row of the server `name`. */
function connectorRowOf(rows: readonly JsonRecord[], name: string): JsonRecord | undefined {
  return rows.find((row) => stringField(row, "name") === name);
}

export { askSession, connectorRowOf, connectorRows };
