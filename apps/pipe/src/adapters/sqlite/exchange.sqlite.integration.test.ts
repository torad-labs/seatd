import { Database } from "bun:sqlite";
import { afterAll, expect, test } from "bun:test";
import { endOwned } from "../../acp/_acp-owned-processes.ts";
import { wireObject } from "../../acp/acp-json.policy.ts";
import { directClient } from "../../stream/_direct-client.adapter.ts";
import { wireNames } from "../../stream/operation-keys.policy.ts";

afterAll(endOwned);

test("a real pipe records a rejected command in both directions without exposing caller material", async () => {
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
  expect(lines).toHaveLength(2);
  expect(lines[0]?.response).toMatchObject({
    [wireNames.requestId]: secret,
    subtype: "error",
    error: "seatd [unsupported] No verified translation is available for this operation.",
  });
  expect(lines.some((line) => line.state === "refused")).toBe(false);
  expect(lines[1]).toMatchObject({
    subtype: "error_during_execution",
    [wireNames.userMessageUuid]: secret,
    [wireNames.isError]: true,
    result: "seatd [unavailable] Missing target, callback or owner evidence.",
  });
  const db = new Database(path, { readonly: true });
  try {
    const rows = db
      .query<{ phase: string; correlation: string; direction: string }, []>(
        "SELECT * FROM exchange ORDER BY seq",
      )
      .all();
    expect(rows.map((row) => row.phase)).toEqual([
      "attempt",
      "unsupported",
      "observation",
      "attempt",
      "unavailable",
      "observation",
    ]);
    expect(rows.map((row) => row.direction)).toContain("to-translator");
    expect(new Set(rows.map((row) => row.correlation)).size).toBe(1);
    expect(JSON.stringify(rows)).not.toContain(secret);
    const sources = db
      .query(
        "SELECT json_extract(data,'$.source') as layer,json_extract(data,'$.cause') as cause FROM exchange WHERE operation='unavailable' ORDER BY seq",
      )
      .all();
    expect(sources).toEqual([
      { layer: "seatd", cause: "translation_gap" },
      { layer: "seatd", cause: "missing_evidence" },
    ]);
  } finally {
    db.close();
  }
});
