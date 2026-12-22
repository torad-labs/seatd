import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { brief, framesOf, launch, parent, registered, send, source, until } from "./_managed-launch.ts";

test("codex runs behind its bridge, and its turn reads like any other agent's", async () => {
  const root = parent();
  const dir = `${root}/run`;
  const child = launch(root, "codex");
  try {
    const token = await registered(root);
    expect(await send(dir, token, { workId: "task:1" })).toMatchObject({ outcome: "accepted" });
    const ended = await until(`${dir}/journal.ndjson`, () =>
      framesOf(dir).find((frame) => frame.kind === "fact" && frame.fact === "turnEnded"),
    );
    expect(ended).toMatchObject({
      payload: { opener: "input-id", reply: brief, status: "succeeded", unconfirmed: [] },
    });
    // The bridge keeps the session open for more work, so whoever started the program ends it.
    child.kill("SIGTERM");
    await child.exited;
    const frames = framesOf(dir);
    expect(frames[0]).toMatchObject({ kind: "catalog", adapter: "codex", source });
    expect(frames.some((frame) => frame.kind === "outcome" && frame.status === "entered")).toBe(true);
    expect(frames.at(-1)).toMatchObject({ kind: "closed", isSealed: true });
    expect(frames.filter((frame) => frame.kind === "gap")).toEqual([]);
  } finally {
    child.kill("SIGKILL");
    await child.exited;
    rmSync(root, { recursive: true, force: true });
  }
});
