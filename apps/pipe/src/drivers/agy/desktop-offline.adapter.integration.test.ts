import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { run } from "./_desktop-offline.adapter.ts";

test("Desktop request, real binding and isolated AGY projection keep identities, scope and uncertainty", async () => {
  const root = mkdtempSync(tmpdir() + "/seatd-offline-");
  try {
    const report = await run(root);
    const entries = new Map(report.records.map((r) => [r.label, r]));
    const recorded = (label: string) => report.effects.filter((e) => e.label === label).map((e) => e.value);
    expect(entries.get("before-init")?.disposition).toBe("unavailable");
    expect(entries.get("out/initialize")?.disposition).toBe("isolated");
    expect(entries.get("permission/wrong-child")?.disposition).toBe("expired");
    expect(recorded("permission/wrong-child")).toEqual([]);
    expect(recorded("permission/late")).toEqual([]);
    expect(recorded("permission/cancel")).toMatchObject([{ channel: "hook", reply: { decision: "deny" } }]);
    expect(recorded("permission/allow")).toMatchObject([{ channel: "hook", reply: { decision: "allow" } }]);
    expect(recorded("opportunity/one")).toMatchObject([
      { channel: "hook", reply: { injectSteps: [{ userMessage: "AB" }] } },
    ]);
    expect(recorded("opportunity/late")).toEqual([]);
    expect(recorded("interrupt/wrong")).toEqual([]);
    expect(recorded("interrupt/scoped")).toMatchObject([
      { channel: "hook", reply: { terminationBehavior: "terminate" } },
    ]);
    expect(entries.get("stream/foreign")?.output).toEqual([]);
    expect(entries.get("stream/duplicate")?.output).toEqual([]);
    expect(entries.get("recovery/disconnect")?.output.at(-1)?.is_error).toBe(true);
    expect(Object.values(report.targetChecks).every(Boolean)).toBe(true);
    expect(recorded("child/stop-one")).toMatchObject([
      { channel: "hook", reply: { terminationBehavior: "terminate" } },
    ]);
    expect(recorded("review/continue")).toEqual([]);
    expect(recorded("review/blocked")).toMatchObject([{ channel: "hook", reply: { decision: "deny" } }]);
    expect(entries.get("question/wrong-call")?.disposition).toBe("expired");
    for (const record of report.records) {
      if (record.serialized !== undefined) expect(record.received).toEqual(record.decoded);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
