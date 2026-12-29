import { expect, test } from "bun:test";
import { err } from "#kernel/result.ts";
import {
  answeredAtOnce,
  argsOf,
  CHOICE,
  exitsOnItsOwn,
  isAlive,
  kindOf,
  launchesOf,
  NEW_PIN,
  newestOf,
  runningAdHoc,
  storedBy,
  wasKilled,
} from "./_declarations-world.ts";
import { createMemoryFeatures } from "./feature-ports.memory.ts";

const Pinned = "11111111-1111-4111-8111-111111111111";

/** What codex takes `-c` and `--resume` for is its own: neither is one of claude's session flags. */
const CODEX_OWN = ["-c", "model=gpt", "--resume", "--session-id", "x"] as const;
const REPEATED = [
  "--verbose",
  "--session-id=stale",
  "-r",
  "previous",
  "--resume=old",
  "--fork-session",
  "--model",
  "opus",
  "-c",
] as const;

/** Arguments a seat with a recorded session is declared with, and all its launches put in front of the one id. */
const DECLARED_CHOICES = [
  ["continue", "claude", ["-c"], [...CHOICE, "--resume"]],
  ["resume", "claude", ["--resume", "recorded", "--verbose"], [...CHOICE, "--verbose", "--resume"]],
  ["repeated", "claude", REPEATED, [...CHOICE, "--verbose", "--model", "opus", "--resume"]],
  ["codex", "codex", CODEX_OWN, [...CODEX_OWN, "resume"]],
] as const;

test("whatever session a seat was declared with, it goes on by the one id recorded or given, and a refused restart leaves it running", async () => {
  const world = createMemoryFeatures();
  const { declarations } = world;
  for (const [seat, provider, extraArgs, beforeId] of DECLARED_CHOICES) {
    declarations.declare({ seat, provider, workDir: "/x", extraArgs, harnessSessionId: "recorded" });
    const answers = [
      await world.drive(declarations.restart({ seat })),
      await world.drive(declarations.restart({ seat })),
    ];
    await exitsOnItsOwn(world, seat);
    answers.push(await world.drive(declarations.resume({ seat })));
    await exitsOnItsOwn(world, seat);
    const adHoc = await runningAdHoc(world, seat);
    answers.push(await world.drive(declarations.restart({ seat })));
    await exitsOnItsOwn(world, seat);
    answers.push(await world.drive(declarations.resume({ seat, sessionId: "given" })));

    expect(answers.map(kindOf), seat).toEqual(["ok", "ok", "ok", "ok", "ok"]);
    const launches = launchesOf(world, seat);
    expect(launches.map(wasKilled), seat).toEqual([true, false, false, true, false, false]);
    expect(
      launches.filter((launched) => launched !== adHoc).map((launched) => launched.spec.args),
      seat,
    ).toEqual(["recorded", "recorded", "recorded", "recorded", "given"].map((id) => [...beforeId, id]));

    const refused = await answeredAtOnce(declarations.restart({ seat, sessionId: "-x" }));
    expect(refused, seat).toEqual(err({ kind: "malformed", reason: "session id must not start with -" }));
    expect(newestOf(world, seat).signals, seat).toEqual([]);
    expect(isAlive(world, seat), seat).toBe(true);
    expect(storedBy(world, seat)?.extraArgs, seat).toEqual(extraArgs);
  }
});

test("a fresh start respects the declared conversation; restart uses only its recorded id", async () => {
  const world = createMemoryFeatures();
  for (const [seat, extraArgs, sessionId, kept] of [
    [
      "long",
      ["--verbose", "--session-id", Pinned, "--model", "opus"],
      Pinned,
      ["--verbose", "--model", "opus"],
    ],
    ["short", ["-rchosen", "--verbose"], "chosen", ["--verbose"]],
  ] as const) {
    world.declarations.declare({ seat, provider: "claude", workDir: "/x", extraArgs });
    expect((await world.drive(world.declarations.start({ seat }))).ok, seat).toBe(true);
    expect(storedBy(world, seat)?.harnessSessionId, seat).toBe(sessionId);
    expect((await world.drive(world.declarations.restart({ seat }))).ok, seat).toBe(true);
    expect(argsOf(world, seat), seat).toEqual([
      [...CHOICE, ...extraArgs],
      [...CHOICE, ...kept, "--resume", sessionId],
    ]);
    expect(isAlive(world, seat), seat).toBe(true);
    expect(storedBy(world, seat)?.extraArgs, seat).toEqual(extraArgs);
    expect(storedBy(world, seat)?.harnessSessionId, seat).toBe(sessionId);
  }
});

test("a never-started seat resumes the declared id or gets exactly one continuation flag", async () => {
  const world = createMemoryFeatures();
  for (const [seat, extraArgs, expected, session] of [
    ["pinned", ["--session-id", Pinned, "--verbose"], ["--verbose", "--resume", Pinned], Pinned],
    ["equals", ["--resume=other", "--verbose"], ["--verbose", "--resume", "other"], "other"],
    ["attached", ["-rchosen"], ["--resume", "chosen"], "chosen"],
    ["continues", ["-c", "--continue", "--verbose"], ["--verbose", "-c"], undefined],
  ] as const) {
    world.declarations.declare({ seat, provider: "claude", workDir: "/x", extraArgs });
    expect((await world.drive(world.declarations.resume({ seat }))).ok, seat).toBe(true);
    expect(argsOf(world, seat), seat).toEqual([[...CHOICE, ...expected]]);
    expect(storedBy(world, seat)?.harnessSessionId, seat).toBe(session);
  }
});

test("a pin and a resume go before the -- in front of a declared prompt", async () => {
  const world = createMemoryFeatures();
  const prompt = ["--", "fix the bug"];
  for (const [seat, provider, sessionArgs] of [
    ["claude-a", "claude", [...CHOICE, "--resume", "recorded"]],
    ["codex-a", "codex", ["resume", "recorded"]],
  ] as const) {
    world.declarations.declare({
      seat,
      provider,
      workDir: "/x",
      extraArgs: prompt,
      harnessSessionId: "recorded",
    });
    expect((await world.drive(world.declarations.resume({ seat }))).ok, seat).toBe(true);
    expect(argsOf(world, seat), seat).toEqual([[...sessionArgs, ...prompt]]);
  }

  world.declarations.declare({ seat: "fresh", provider: "claude", workDir: "/x", extraArgs: prompt });
  expect((await world.drive(world.declarations.start({ seat: "fresh" }))).ok).toBe(true);
  expect(argsOf(world, "fresh")).toEqual([[...CHOICE, "--session-id", NEW_PIN, ...prompt]]);
});

test("a declared session flag with an empty value is refused at resume rather than continuing the folder's newest", async () => {
  const world = createMemoryFeatures();
  world.declarations.declare({
    seat: "builder-a",
    provider: "claude",
    workDir: "/x",
    extraArgs: ["--session-id="],
  });

  const refused = await answeredAtOnce(world.declarations.resume({ seat: "builder-a" }));
  const given = await world.drive(world.declarations.resume({ seat: "builder-a", sessionId: "named" }));

  expect(refused).toEqual(
    err({ kind: "malformed", reason: "the declared session flag names an empty session id" }),
  );
  // An id given on the call still wins, so the seat can be resumed.
  expect(given.ok).toBe(true);
  expect(argsOf(world, "builder-a")).toEqual([[...CHOICE, "--resume", "named"]]);
});
