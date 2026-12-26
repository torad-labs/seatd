import { expect, test } from "bun:test";
import { inFolder, ofKind, pipe } from "./_driven-scene.ts";

const PEER = Bun.fileURLToPath(new URL("../../stream-v2/_managed-peer.adapter.ts", import.meta.url));

test("a client changes the settings of a program that speaks Claude's stream, and hears it when that refuses", async () => {
  await inFolder(async (root) => {
    const asked = [
      { id: "m1", name: "set_model", payload: { value: "known" } },
      { id: "e1", name: "set_effort", payload: { value: "high" } },
      { id: "p1", name: "set_mode", payload: { value: "plan" } },
      { id: "m2", name: "set_model", payload: { value: "unknown" } },
    ];
    const program = [process.execPath, PEER, "claude-stream", "settings"];
    const args = ["--stream-v2", `${root}/run`, "--adapter", "claude-stream", "--translator", "filter"];
    const ran = await pipe(
      [...args, "--", ...program],
      asked.map((line) => `${JSON.stringify(line)}\n`).join(""),
    );
    expect(ran.code).toBe(0);
    const settled = [
      ["m1", "ready"],
      ["e1", "ready"],
      ["p1", "ready"],
      ["m2", "failed"],
    ].map(([action, status]) => ({ name: "session", payload: { action, status } }));
    const told = ofKind(ran, "fact").map((event) => event?.fact);
    expect(told.filter((fact) => Bun.deepMatch({ name: "session" }, fact))).toMatchObject(settled);
    expect(ofKind(ran, "refused")).toEqual([{ kind: "refused", id: "m2", reason: "no such model" }]);
  });
});
