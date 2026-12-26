import { expect, test } from "bun:test";
import { readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import { brief, framesOf, launch, parent, registered, send, source, until } from "./_managed-launch.ts";

test("codex runs behind its bridge, and its turn reads like any other agent's", async () => {
  const root = parent();
  const dir = `${root}/run`;
  const child = launch(root, "codex");
  try {
    const token = await registered(root);
    expect(await send(dir, token, { workId: "task:1" })).toMatchObject({ outcome: "accepted" });
    const ended = await until(() =>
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

/** The files under `root` that hold `text`. */
function holding(root: string, text: string): readonly string[] {
  return readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter((name) => statSync(`${root}/${name}`).isFile())
    .filter((name) => readFileSync(`${root}/${name}`).includes(text));
}

test("a secret given to codex reaches it and is in no file, and the answers beside it are on record", async () => {
  const root = parent();
  const dir = `${root}/run`;
  const child = launch(root, "codex", "secret");
  try {
    const token = await registered(root);
    await send(dir, token, {});
    const opened = await until(() =>
      framesOf(dir).find((frame) => frame.kind === "fact" && frame.fact === "promptOpened"),
    );
    if (opened.kind !== "fact" || !isJsonObjectValue(opened.payload)) {
      throw new Error("no question");
    }
    const { native, call, prompt } = opened.payload;
    if (typeof native !== "string" || typeof call !== "string" || typeof prompt !== "string") {
      throw new Error("incomplete prompt identity");
    }
    const answer = {
      class: "control",
      kind: "answer_question",
      targetEntity: { kind: "prompt", id: prompt },
      payload: { native, call, prompt, answers: { host: "db.test", token: "s3cret-token" } },
    };
    expect(await send(dir, token, { ...answer, id: "answer" })).toMatchObject({ outcome: "accepted" });
    const ended = await until(() =>
      framesOf(dir).find((frame) => frame.kind === "fact" && frame.fact === "turnEnded"),
    );
    expect(ended).toMatchObject({ payload: { reply: "db.test 12", status: "succeeded" } });
    // One that comes too late is refused, and no more written down than the first.
    expect(await send(dir, token, { ...answer, id: "late" })).toMatchObject({ outcome: "refused" });
    child.kill("SIGTERM");
    await child.exited;
    expect(holding(root, "s3cret-token")).toEqual([]);
    const actions = framesOf(dir).filter((frame) => frame.kind === "action");
    expect(actions.find(({ actionId }) => actionId === "answer")).toMatchObject({
      args: { answers: { host: "db.test", token: "[secret]" } },
    });
  } finally {
    child.kill("SIGKILL");
    await child.exited;
    rmSync(root, { recursive: true, force: true });
  }
});
