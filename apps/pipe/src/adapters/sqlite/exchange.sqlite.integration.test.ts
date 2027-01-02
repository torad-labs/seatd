import { Database } from "bun:sqlite";
import { afterAll, expect, test } from "bun:test";
import { endOwned } from "../../acp/_acp-owned-processes.ts";
import { wireObject } from "../../acp/acp-json.policy.ts";
import { directClient } from "../../stream/_direct-client.adapter.ts";
import { wireNames } from "../../stream/operation-keys.policy.ts";

afterAll(endOwned);

test("a pipe whose AGY cannot be started answers each thing sent, and records it without exposing caller material", async () => {
  const secret = crypto.randomUUID();
  const control = wireObject([
    ["type", "control_request"],
    ["request_id", secret],
    ["request", { subtype: secret, token: secret }],
  ]);
  const { lines, path } = await directClient([
    control,
    { type: "user", uuid: secret, message: { role: "user", content: secret } },
  ]);
  // The first answer is to the opening the pipe made for a caller that made none.
  const unsent = "seatd [handoff_closed] Connection closed before the command could enter the adapter.";
  const [opening, refused, lost, ...more] = lines;
  expect(opening?.response).toMatchObject({ subtype: "error" });
  expect(more).toEqual([]);
  expect(refused?.response).toMatchObject({
    [wireNames.requestId]: secret,
    subtype: "error",
    error: unsent,
  });
  expect(lines.some((line) => line.state === "refused")).toBe(false);
  expect(lost).toMatchObject({
    subtype: "error_during_execution",
    [wireNames.userMessageUuid]: secret,
    [wireNames.isError]: true,
    result: unsent,
  });
  const db = new Database(path, { readonly: true });
  try {
    const rows = db
      .query<{ phase: string; correlation: string; direction: string }, []>(
        "SELECT * FROM exchange ORDER BY seq",
      )
      .all();
    const sent = rows.filter((row) => row.correlation === rows.at(-1)?.correlation);
    expect(sent.map((row) => row.phase)).toEqual([
      "attempt",
      "failure",
      "observation",
      "attempt",
      "failure",
      "observation",
    ]);
    expect(rows.map((row) => row.direction)).toContain("to-translator");
    expect(JSON.stringify(rows)).not.toContain(secret);
    const sources = db
      .query(
        "SELECT json_extract(data,'$.source') as layer,json_extract(data,'$.cause') as cause FROM exchange WHERE operation='unavailable' ORDER BY seq",
      )
      .all();
    expect(sources).toEqual([
      { layer: "seatd", cause: "failed_io" },
      { layer: "seatd", cause: "unsent" },
      { layer: "seatd", cause: "unsent" },
    ]);
  } finally {
    db.close();
  }
});
