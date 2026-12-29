import { describe, expect, test } from "bun:test";
import { seatNamed } from "#kernel/_seat-names.ts";
import {
  builder,
  DECLARE_ARGS,
  declaredBuilder,
  harness,
  refusalOf,
  replyOf,
  reviewer,
  typedInto,
  WAKE_TEXT,
} from "./_dispatch-world.ts";

describe("declare and undeclare", () => {
  test("updates preserve omitted fields, explicit lists replace them and undeclare removes the result once", async () => {
    const world = harness();
    const refusal = refusalOf(await world.run("declare", { ...DECLARE_ARGS, workDir: "relative/dir" }));
    expect(refusal).toEqual({ code: "MALFORMED", reason: "workDir must be an absolute path" });
    const spawn = { seat: "builder-a", provider: "claude", workDir: "relative/dir" };
    expect(refusalOf(await world.run("spawn", spawn))).toEqual(refusal);
    expect(world.features.launcher.processes).toEqual([]);
    expect(world.features.declarations.listDeclarations()).toEqual([]);
    const first = replyOf(await world.run("declare", { ...DECLARE_ARGS, harnessSessionId: "sess-1" }));
    expect(first).toEqual({ seat: "builder-a", updated: false });
    const second = replyOf(
      await world.run("declare", { ...DECLARE_ARGS, effort: "low", extraArgs: ["--a"] }),
    );
    expect(second).toEqual({ seat: "builder-a", updated: true });
    await world.run("declare", DECLARE_ARGS);
    expect(declaredBuilder(world)).toMatchObject({ effort: "low", extraArgs: ["--a"] });
    await world.run("declare", { ...DECLARE_ARGS, extraArgs: [] });
    expect(declaredBuilder(world)).toMatchObject({ effort: "low", extraArgs: [] });
    await world.run("declare", {
      seat: "reviewer-b",
      provider: "local",
      workDir: "/home/m/y",
      endpoint: "http://127.0.0.1:8080/v1",
    });
    expect(world.features.declarations.listDeclarations()).toMatchObject([
      { ok: true, value: { seat: builder, harnessSessionId: "sess-1", endpoint: undefined } },
      { ok: true, value: { seat: reviewer, provider: "local", endpoint: "http://127.0.0.1:8080/v1" } },
    ]);
    expect(replyOf(await world.run("undeclare", { seat: "builder-a" }))).toEqual({
      seat: "builder-a",
      removed: true,
    });
    expect(refusalOf(await world.run("undeclare", { seat: "builder-a" }))).toEqual({
      code: "UNKNOWN_SEAT",
      reason: "unknown seat: builder-a",
    });
    expect(world.features.declarations.listDeclarations()).toMatchObject([
      { ok: true, value: { seat: reviewer } },
    ]);
  });
});

/** A run's id as a reply names it. */
const SEAT_EPISODE = /^seat_[1-9]\d*$/u;

describe("what a start answers", () => {
  test("start reports the new seat, its episode, any discarded session and the wake actually typed, which a shell gets none of", async () => {
    const world = harness();
    const reply = replyOf(
      await world.run("start", { seat: "builder-a", provider: "claude", workDir: "/home/m/x" }),
    );
    const process = world.features.processOf(builder);
    expect(reply.seat).toBe("builder-a");
    expect(reply.pid).toBe(process.pid);
    expect(reply.token).toBe(process.spec.env.TORAD_SEAT_TOKEN);
    expect(reply.wakeSent).toBe(true);
    expect(typedInto(world, builder)).toBe(WAKE_TEXT);
    expect(reply.warnings).toEqual([]);
    expect(reply.episode).toMatch(SEAT_EPISODE);
    expect(Object.keys(reply)).toEqual(["seat", "pid", "token", "wakeSent", "warnings", "episode"]);
    replyOf(await world.run("stop", { seat: "builder-a" }));
    await world.run("declare", DECLARE_ARGS);
    const fresh = replyOf(await world.run("start", { seat: "builder-a", resumeSessionId: "abc" }));
    expect(fresh.warnings).toEqual(["discardedSessionIdWarning"]);
    await world.run("declare", { seat: "shell-c", provider: "shell", workDir: "/home/m/x" });
    const shell = replyOf(await world.run("start", { seat: "shell-c" }));
    expect(shell.wakeSent).toBe(false);
    expect<string>(world.features.processOf(seatNamed("shell-c")).spec.executable).toBe("/bin/bash");
    expect(typedInto(world, seatNamed("shell-c"))).toBe("");
  });
});

describe("what a start, resume and restart keep", () => {
  test("what the caller leaves out keeps the declaration, and the caller's session id is what the seat resumes", async () => {
    const world = harness();
    await world.run("declare", { ...DECLARE_ARGS, extraArgs: ["--a"] });
    replyOf(await world.run("start", { seat: "builder-a" }));
    expect(declaredBuilder(world)).toMatchObject({
      provider: "claude",
      workDir: "/home/m/x",
      effort: "high",
      extraArgs: ["--a"],
    });
    expect(declaredBuilder(world).model).toBeUndefined();
    await world.run("stop", { seat: "builder-a" });
    replyOf(
      await world.run("start", {
        seat: "builder-a",
        provider: "claude",
        workDir: "/home/m/x",
        model: "m1",
        effort: "low",
        extraArgs: [],
      }),
    );
    expect(declaredBuilder(world)).toMatchObject({ model: "m1", effort: "low", extraArgs: [] });
    await world.run("stop", { seat: "builder-a" });
    replyOf(await world.run("resume", { seat: "builder-a", sessionId: "def" }));
    const resumed = ["--model", "m1", "--effort", "low", "--resume", "def"];
    const before = world.features.processOf(builder);
    expect(before.spec.args).toEqual(resumed);
    replyOf(await world.features.drive(world.run("restart", { seat: "builder-a" })));
    const after = world.features.processOf(builder);
    expect(after.pid).not.toBe(before.pid);
    expect(after.spec.args).toEqual(resumed);
  });
});

describe("the refusals of a launch", () => {
  test("the refusals of a launch keep the codes spawn gives them", async () => {
    const world = harness({ maxSeats: 1 });
    await world.run("declare", DECLARE_ARGS);
    replyOf(await world.run("start", { seat: "builder-a" }));
    expect(refusalOf(await world.run("start", { seat: "builder-a" }))).toEqual({
      code: "SPAWN_FAILED",
      reason: "seat already spawned: builder-a",
    });
    expect(refusalOf(await world.run("start", { seat: "reviewer-b" }))).toEqual({
      code: "MALFORMED",
      reason: "not declared and no --provider/--work-dir",
    });
    expect(
      refusalOf(await world.run("start", { seat: "reviewer-b", provider: "claude", workDir: "/home/m/y" })),
    ).toEqual({
      code: "BACKEND_DENIED",
      reason: "SEAT_CAPACITY_EXHAUSTED: 1/1 seats occupied (1 live, 0 exited-with-pending-scope)",
    });
    expect(refusalOf(await world.run("restart", { seat: "never-declared" }))).toEqual({
      code: "MALFORMED",
      reason: "not declared and no --provider/--work-dir",
    });
    await world.run("declare", { seat: "codex-c", provider: "codex", workDir: "/home/m/z" });
    expect(refusalOf(await world.run("resume", { seat: "codex-c" }))).toEqual({
      code: "SPAWN_FAILED",
      reason: "picker-only resume is not automatable",
    });
  });
});
