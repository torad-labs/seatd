import { Database } from "bun:sqlite";
import { afterAll, expect, test } from "bun:test";
import { endOwned } from "../../acp/_acp-owned-processes.ts";
import { wireObject } from "../../acp/acp-json.policy.ts";
import { directClient } from "../../stream/_direct-client.adapter.ts";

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
  expect(lines[0]?.response).toMatchObject({ subtype: "error", error: "unsupported" });
  expect(lines[1]?.subtype).toBe("error_during_execution");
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
  } finally {
    db.close();
  }
});
