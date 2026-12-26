import { expect, test } from "bun:test";
import { readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { PipeAction } from "@seatd/protocol/pipe-actions.types";
import { fingerprint } from "../../actions-v2/action-fingerprint.service.ts";
import {
  brief,
  framesOf,
  launch,
  parent,
  registered,
  send,
  sender,
  source,
  until,
} from "./_managed-launch.ts";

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

/** The answer to the form `codex` asks to have filled in, as whoever drives it gives one. */
async function answerTo(dir: string): Promise<{
  readonly native: string;
  readonly answer: Pick<PipeAction, "class" | "kind" | "payload"> &
    Required<Pick<PipeAction, "targetEntity">>;
}> {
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
  return {
    native,
    answer: {
      class: "control",
      kind: "answer_question",
      targetEntity: { kind: "prompt", id: prompt },
      payload: { native, call, prompt, answers: { host: "db.test", token: "s3cret-token" } },
    },
  };
}

test("a secret given to codex reaches it and is in no file, however the answer was addressed", async () => {
  const root = parent();
  const dir = `${root}/run`;
  const child = launch(root, "codex", "secret");
  try {
    const token = await registered(root);
    await send(dir, token, {});
    const { native, answer } = await answerTo(dir);
    // Named by the program's own id, or by none, it is refused, and is a secret all the same.
    const { targetEntity, ...untargeted } = answer;
    const misnamed = { ...answer, targetEntity: { ...targetEntity, id: native } };
    expect(await send(dir, token, { ...misnamed, id: "misnamed" })).toMatchObject({ outcome: "refused" });
    expect(await send(dir, token, { ...untargeted, id: "untargeted" })).toMatchObject({ outcome: "refused" });
    // Under the name adapters have for an answer it is taken, and refused before it reaches one.
    await send(dir, token, { ...answer, class: "ordinary", kind: "question", id: "renamed" });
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
    // Nor is a digest of the answer, which a short secret could be guessed from.
    const whole = { ...answer, source, sender, id: "answer" };
    expect(holding(root, fingerprint({ ...whole, expectedGeneration: 1, expectedChild: 1 }))).toEqual([]);
    const actions = framesOf(dir).filter((frame) => frame.kind === "action");
    expect(actions.find(({ actionId }) => actionId === "answer")).toMatchObject({
      args: { answers: { host: "[secret]", token: "[secret]" } },
    });
  } finally {
    child.kill("SIGKILL");
    await child.exited;
    rmSync(root, { recursive: true, force: true });
  }
});

test("what codex asks in a form with nothing secret in it is on record as it was answered", async () => {
  const root = parent();
  const dir = `${root}/run`;
  const child = launch(root, "codex", "form");
  try {
    const token = await registered(root);
    await send(dir, token, {});
    const { answer } = await answerTo(dir);
    expect(await send(dir, token, { ...answer, id: "answer" })).toMatchObject({ outcome: "accepted" });
    await until(() => framesOf(dir).find((frame) => frame.kind === "fact" && frame.fact === "turnEnded"));
    child.kill("SIGTERM");
    await child.exited;
    const actions = framesOf(dir).filter((frame) => frame.kind === "action");
    expect(actions.find(({ actionId }) => actionId === "answer")).toMatchObject({ args: answer.payload });
  } finally {
    child.kill("SIGKILL");
    await child.exited;
    rmSync(root, { recursive: true, force: true });
  }
});
