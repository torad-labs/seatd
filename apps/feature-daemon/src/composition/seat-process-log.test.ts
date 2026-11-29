import { describe, expect, test } from "bun:test";
import type { LaunchedCommand } from "#features/harnesses/harness.types.ts";
import { createEpisodeRepositoryMemory } from "#features/seats/episode.repository.memory.ts";
import {
  alpha,
  beta,
  CODEX_IN_SHARED,
  CODEX_IN_SHARED_PLACE,
  EARLIER_EPISODE_ENDED_MS,
  EPISODE_ENDED_AGAIN_MS,
  EPISODE_ENDED_MS,
  EXIT_SEEN_MS,
  ended,
  FIRST_PID,
  FIRST_START_MS,
  harnessesOf,
  LONG_AFTER_MS,
  OWNERSHIP_LOST_MS,
  ownershipLost,
  PAST_REACH_BY_MS,
  REACH_MS,
  RESUMED,
  rig,
  SECOND_START_MS,
  SHELL_ELSEWHERE,
  SHELL_ELSEWHERE_PLACE,
  START_WITHIN_REACH_MS,
  specOf,
  started,
  WELL_PAST_REACH_MS,
} from "./_seat-process-log-rig.ts";

/** Each launch of codex that the tests read a session from, as the profile of its executable reads it. */
function sessionLaunches(): readonly LaunchedCommand[] {
  const codexWith = (args: readonly string[]): LaunchedCommand => ({ ...CODEX_IN_SHARED, args });
  return [
    codexWith([...CODEX_IN_SHARED.args, "exec", "resume", RESUMED]),
    codexWith(["exec", "-C", "shared-checkout", "resume", RESUMED]),
    codexWith(["e", "resume", RESUMED]),
    codexWith(["resume", RESUMED]),
    // --yolo is codex's own alias of --dangerously-bypass-approvals-and-sandbox.
    codexWith(["--yolo", "exec", "resume", RESUMED]),
    // Every word after -i is an image, so this launch resumes nothing.
    codexWith(["-i", "exec", "resume", RESUMED]),
    // --last makes the id a prompt and resumes the newest session, which the launch does not name.
    codexWith(["exec", "resume", RESUMED, "--last"]),
    // uuid's parser takes only a lower-case URN prefix, so codex reads this word as a thread's name.
    codexWith(["exec", "resume", `URN:UUID:${RESUMED}`]),
    {
      executable: "/usr/local/bin/claude",
      workDir: "/home/m/checkout",
      args: ["--session-id", "pinned-session"],
    },
    CODEX_IN_SHARED,
    { executable: "/usr/local/bin/codex-wrapper", workDir: "/home/m", args: ["exec", "resume", RESUMED] },
  ];
}

/** The session each of those launches runs, in order. */
const SESSIONS_RUN: (string | undefined)[] = [
  RESUMED,
  RESUMED,
  RESUMED,
  RESUMED,
  RESUMED,
  undefined,
  undefined,
  undefined,
  "pinned-session",
  undefined,
  undefined,
];

describe("seat process log, a launch's place", () => {
  test("a launched process is listed running, placed as its executable's profile reads its launch", async () => {
    const { log, start } = rig();
    await start(alpha, { launch: CODEX_IN_SHARED, startedAt: FIRST_START_MS });
    await start(beta, { launch: SHELL_ELSEWHERE, startedAt: SECOND_START_MS });

    expect(log.list()).toEqual([
      {
        seat: alpha,
        process: { pid: FIRST_PID, startedAtMs: FIRST_START_MS },
        place: CODEX_IN_SHARED_PLACE,
        isRunning: true,
      },
      {
        seat: beta,
        process: { pid: FIRST_PID + 1, startedAtMs: SECOND_START_MS },
        place: SHELL_ELSEWHERE_PLACE,
        isRunning: true,
      },
    ]);
  });

  test("each launch is placed by the profile its executable names, built in or configured, and by none when it names none", async () => {
    const { log, start } = rig(undefined, harnessesOf([{ provider: "quill", executable: "quill" }]));
    const launches: readonly LaunchedCommand[] = [
      { executable: "/usr/local/bin/claude", workDir: "/home/m/checkout", args: ["--model", "opus"] },
      { executable: "/home/m/.local/bin/codex", workDir: "/home/m/checkout", args: ["--worktree"] },
      { executable: "/srv/providers/quill", workDir: "/home/m/checkout", args: ["-C", "elsewhere"] },
      { executable: "/usr/local/bin/codex-wrapper", workDir: "/home/m/checkout", args: [] },
    ];
    for (const [index, launch] of launches.entries()) {
      await start(alpha, { launch, startedAt: FIRST_START_MS + index });
    }

    expect(log.list().map((entry) => entry.place)).toEqual([
      { provider: "claude", workDir: "/home/m/checkout" },
      { provider: "codex", workDir: undefined },
      { provider: "quill", workDir: "/home/m/checkout" },
      { provider: undefined, workDir: "/home/m/checkout" },
    ]);
  });
});

describe("seat process log, the session a launch names", () => {
  test("a process is listed with the session its own launch names, as its executable's profile reads the launch", async () => {
    const { log, start } = rig();
    for (const [index, launch] of sessionLaunches().entries()) {
      await start(alpha, { launch, startedAt: FIRST_START_MS + index });
    }

    expect(log.list().map((entry) => entry.launchedSessionId)).toEqual(SESSIONS_RUN);
  });

  test("an exited process keeps the session its launch named", async () => {
    const { log, start, exit, at } = rig();
    const resumed = {
      ...CODEX_IN_SHARED,
      args: [...CODEX_IN_SHARED.args, "exec", "resume", RESUMED],
    };
    const { process: alphaProcess } = await start(alpha, { launch: resumed, startedAt: FIRST_START_MS });

    at(EXIT_SEEN_MS);
    await exit(alphaProcess);
    expect(log.list()).toEqual([
      {
        seat: alpha,
        process: { pid: FIRST_PID, startedAtMs: FIRST_START_MS },
        place: CODEX_IN_SHARED_PLACE,
        isRunning: false,
        exitedAtMs: EXIT_SEEN_MS,
        launchedSessionId: RESUMED,
      },
    ]);
  });
});

describe("seat process log, a process's exit", () => {
  test("a process is listed exited once its own exit is seen, with when it was seen, and keeps where its launch placed it", async () => {
    const { log, start, exit, at } = rig();
    const { process: alphaProcess } = await start(alpha, {
      launch: CODEX_IN_SHARED,
      startedAt: FIRST_START_MS,
    });

    at(EXIT_SEEN_MS);
    await exit(alphaProcess);
    expect(log.list()).toEqual([
      {
        seat: alpha,
        process: { pid: FIRST_PID, startedAtMs: FIRST_START_MS },
        place: CODEX_IN_SHARED_PLACE,
        isRunning: false,
        exitedAtMs: EXIT_SEEN_MS,
      },
    ]);
  });

  test("an episode that ends while its process runs on leaves the process listed running and kept, until it exits", async () => {
    const { log, start, exit, at } = rig();
    at(FIRST_START_MS);
    const { id, process: alphaProcess } = await start(alpha, {
      launch: CODEX_IN_SHARED,
      startedAt: FIRST_START_MS,
    });

    expect(log.episodes.stampTerminal(id, ownershipLost(OWNERSHIP_LOST_MS))).toBe(true);
    at(LONG_AFTER_MS);
    expect(log.list().map((entry) => [entry.process.pid, entry.isRunning])).toEqual([[FIRST_PID, true]]);

    await exit(alphaProcess);
    expect(log.list()).toEqual([]);
  });

  test("a process still running is listed however long ago it started", async () => {
    const { log, start, at } = rig();
    at(FIRST_START_MS);
    await start(alpha, { launch: CODEX_IN_SHARED, startedAt: FIRST_START_MS });
    at(LONG_AFTER_MS);
    expect(log.list().map((entry) => [entry.process.pid, entry.isRunning])).toEqual([[FIRST_PID, true]]);
  });
});

describe("seat process log, as the seat service uses it", () => {
  test("a spawn the launcher refuses is answered as the launcher answered it, and logs no process", async () => {
    const { log, launcher } = rig();
    launcher.failNextSpawn("no terminal left");

    const launched = await log.launcher.spawn(specOf(CODEX_IN_SHARED));
    if (launched.ok) {
      throw new Error("the log launched a process the launcher refused");
    }
    expect(launched.error).toEqual({ kind: "launchFailed", reason: "no terminal left" });
    expect(log.list()).toEqual([]);
  });

  test("the seat service reads and writes the stored episodes through the log", () => {
    const { log, stored } = rig();
    const id = log.episodes.open({
      ...started(alpha, { pid: FIRST_PID, startedAt: FIRST_START_MS }),
      label: "episode-7",
    });
    expect(stored.get(id)?.pid).toBe(FIRST_PID);
    expect(log.episodes.hasLabel("episode-7")).toBe(true);
    expect(log.episodes.listOpen().map((open) => open.id)).toEqual([id]);

    expect(log.episodes.stampTerminal(id, ended(EPISODE_ENDED_MS))).toBe(true);
    expect(log.episodes.stampTerminal(id, ended(EPISODE_ENDED_AGAIN_MS))).toBe(false);
    expect(stored.get(id)?.terminal?.at).toBe(EPISODE_ENDED_MS);
    expect(log.episodes.get(id)?.terminal?.at).toBe(EPISODE_ENDED_MS);
  });
});

describe("seat process log, how long an exited process stays listed", () => {
  test("an exited process stays listed while a process could still start within reach of it", async () => {
    const { log, start, exit, at } = rig();
    at(FIRST_START_MS);
    const { process: alphaProcess } = await start(alpha, {
      launch: CODEX_IN_SHARED,
      startedAt: FIRST_START_MS,
    });
    await exit(alphaProcess);

    at(FIRST_START_MS + REACH_MS);
    expect(log.list().map((entry) => entry.process.pid)).toEqual([FIRST_PID]);
    at(FIRST_START_MS + REACH_MS + 1);
    expect(log.list()).toEqual([]);
  });

  test("an exited process stays listed while one still running started within reach of it", async () => {
    const { log, start, exit, at } = rig();
    at(FIRST_START_MS);
    const { process: alphaProcess } = await start(alpha, {
      launch: CODEX_IN_SHARED,
      startedAt: FIRST_START_MS,
    });
    await start(beta, { launch: CODEX_IN_SHARED, startedAt: START_WITHIN_REACH_MS });
    await exit(alphaProcess);

    at(WELL_PAST_REACH_MS);
    expect(log.list().map((entry) => [entry.process.pid, entry.isRunning])).toEqual([
      [FIRST_PID, false],
      [FIRST_PID + 1, true],
    ]);
  });

  test("an exited process no running one started within reach of is dropped once its reach has passed", async () => {
    const { log, start, exit, at } = rig();
    at(FIRST_START_MS);
    const { process: alphaProcess } = await start(alpha, {
      launch: CODEX_IN_SHARED,
      startedAt: FIRST_START_MS,
    });
    await exit(alphaProcess);
    at(FIRST_START_MS + REACH_MS + PAST_REACH_BY_MS);
    await start(beta, { launch: CODEX_IN_SHARED, startedAt: FIRST_START_MS + REACH_MS + PAST_REACH_BY_MS });

    expect(log.list().map((entry) => entry.process.pid)).toEqual([FIRST_PID + 1]);
  });
});

describe("seat process log, an earlier run's episode", () => {
  test("an episode an earlier run left open is known only by its start: exited, launched as nobody can say", () => {
    const stored = createEpisodeRepositoryMemory();
    const earlier = stored.open(started(alpha, { pid: FIRST_PID, startedAt: FIRST_START_MS }));
    const { log, at } = rig(stored);
    at(FIRST_START_MS);
    const listed = [
      {
        seat: alpha,
        process: { pid: FIRST_PID, startedAtMs: FIRST_START_MS },
        place: undefined,
        isRunning: false,
      },
    ];
    expect(log.list()).toEqual(listed);

    log.episodes.stampTerminal(earlier, ended(EARLIER_EPISODE_ENDED_MS));
    expect(log.list()).toEqual(listed);
  });
});
