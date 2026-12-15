import { describe, expect, test } from "bun:test";
import {
  builder,
  DECLARE_ARGS,
  declaredBuilder,
  harness,
  refusalOf,
  replyOf,
  reviewer,
  seatNamed,
  typedInto,
  WAKE_TEXT,
} from "./_dispatch-world.ts";

describe("declare and undeclare", () => {
  test("a first declaration is not an update and a second one is", async () => {
    const world = harness();
    const first = replyOf(await world.run("declare", DECLARE_ARGS));
    expect(first).toEqual({ seat: "builder-a", updated: false });
    const second = replyOf(await world.run("declare", { ...DECLARE_ARGS, effort: "low" }));
    expect(second).toEqual({ seat: "builder-a", updated: true });
  });

  test("undeclare removes a declared seat and refuses one that was never declared", async () => {
    const world = harness();
    await world.run("declare", DECLARE_ARGS);
    expect(replyOf(await world.run("undeclare", { seat: "builder-a" }))).toEqual({
      seat: "builder-a",
      removed: true,
    });
    expect(refusalOf(await world.run("undeclare", { seat: "builder-a" }))).toEqual({
      code: "UNKNOWN_SEAT",
      reason: "unknown seat: builder-a",
    });
  });

  test("the service's refusal of the declaration fields is MALFORMED with its reason, and nothing is declared", async () => {
    const world = harness();
    const refusal = refusalOf(await world.run("declare", { ...DECLARE_ARGS, workDir: "relative/dir" }));
    expect(refusal).toEqual({ code: "MALFORMED", reason: "workDir must be an absolute path" });
    expect(world.features.declarations.listDeclarations()).toEqual([]);
  });

  test("a field the caller leaves out keeps its stored value, and an empty list is not a field left out", async () => {
    const world = harness();
    await world.run("declare", { ...DECLARE_ARGS, effort: "low", extraArgs: ["--a"] });
    await world.run("declare", DECLARE_ARGS);
    expect(declaredBuilder(world)).toMatchObject({ effort: "low", extraArgs: ["--a"] });
    await world.run("declare", { ...DECLARE_ARGS, extraArgs: [] });
    expect(declaredBuilder(world)).toMatchObject({ effort: "low", extraArgs: [] });
  });

  test("the harness session and a local seat's endpoint reach the declaration", async () => {
    const world = harness();
    await world.run("declare", { ...DECLARE_ARGS, harnessSessionId: "sess-1" });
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
  });
});

/** A run's id as a reply names it. */
const SEAT_EPISODE = /^seat_[1-9]\d*$/u;

describe("what a start answers", () => {
  test("a start answers the spawn shape: the seat's own pid and token, the wake typed into it, the run it started, and no other key", async () => {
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
  });

  test("a started seat is not owned by the connection that asked for it", async () => {
    const world = harness();
    await world.run("declare", DECLARE_ARGS);
    // A `spawned` outcome would make the connection stamp the episode faultTruncated when the
    // short-lived CLI hangs up, so a lifecycle verb must answer a plain reply.
    expect((await world.run("start", { seat: "builder-a" })).kind).toBe("reply");
    expect((await world.run("stop", { seat: "builder-a" })).kind).toBe("reply");
    expect((await world.run("resume", { seat: "builder-a" })).kind).toBe("reply");
    expect((await world.features.drive(world.run("restart", { seat: "builder-a" }))).kind).toBe("reply");
  });

  test("the service's warnings reach the reply, and a shell seat is started without a wake", async () => {
    const world = harness();
    await world.run("declare", DECLARE_ARGS);
    const fresh = replyOf(await world.run("start", { seat: "builder-a", resumeSessionId: "abc" }));
    expect(fresh.warnings).toEqual(["discardedSessionIdWarning"]);
    await world.run("declare", { seat: "shell-c", provider: "shell", workDir: "/home/m/x" });
    const shell = replyOf(await world.run("start", { seat: "shell-c" }));
    expect(shell.wakeSent).toBe(false);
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
    expect(world.features.processOf(builder).spec.args).toEqual([
      "--model",
      "m1",
      "--effort",
      "low",
      "--resume",
      "def",
    ]);
    replyOf(await world.features.drive(world.run("restart", { seat: "builder-a" })));
    expect(world.features.processOf(builder).spec.args).toEqual([
      "--model",
      "m1",
      "--effort",
      "low",
      "--resume",
      "def",
    ]);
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
    await world.run("declare", { seat: "codex-c", provider: "codex", workDir: "/home/m/z" });
    expect(refusalOf(await world.run("resume", { seat: "codex-c" }))).toEqual({
      code: "SPAWN_FAILED",
      reason: "picker-only resume is not automatable",
    });
  });
});
