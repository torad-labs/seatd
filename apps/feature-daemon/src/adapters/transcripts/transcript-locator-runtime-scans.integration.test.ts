import { expect, test } from "bun:test";
import { chmodSync, linkSync, mkdirSync, statSync } from "node:fs";
import { hostFacts } from "./_process-scope-fixtures.ts";
import { adapterFor, seatNamed, withAsyncHome } from "./_transcript-locator-fixtures.ts";
import { PROCESS_START_MS } from "./_transcript-moments.ts";
import { codexRoot, holdRollouts, writeRollout } from "./_transcript-rollouts.ts";
import type { SeatProcess } from "./transcript-locator.adapter.ts";

/** Exceeds the bounded procfs scan with real descriptors, including when the rollout fd is listed first. */
const OVER_SCAN_LIMIT = 4097;
const PRIVATE_DIRECTORY_MODE = 0o700;
const WORK_DIR = "/work/shared";
const SESSION_ID = "runtime-session";

function sharedRollout(homeDir: string): string {
  return writeRollout({
    root: codexRoot(homeDir),
    sessionId: SESSION_ID,
    cwd: WORK_DIR,
    startedAtMs: Date.now(),
  });
}

test.each(["over-limit", "unreadable"])(
  "an %s scan proves neither ownership nor absence of a rival",
  async (scan) => {
    await withAsyncHome(async (homeDir) => {
      const shared = sharedRollout(homeDir);
      await using writer = await holdRollouts([shared], ["--future-value", "resume"]);
      const recorded: string[] = [];
      const declaration = { provider: "codex", workDir: WORK_DIR };
      const checkContention = (competing: SeatProcess, pin: { harnessSessionId?: string }): void => {
        const adapter = adapterFor(
          homeDir,
          {
            "builder-a": { ...declaration, ...pin, process: writer.process },
            "builder-b": { ...declaration, process: competing },
          },
          { recordsInto: recorded },
        );
        // Looking up the uninspectable process first must not manufacture a remembered pin either.
        expect(adapter.locate(seatNamed("builder-b"))).toBeUndefined();
        expect(adapter.runningSession(seatNamed("builder-b"))).toBeUndefined();
        expect(adapter.locate(seatNamed("builder-a"))).toBeUndefined();
        expect(adapter.runningSession(seatNamed("builder-a"))).toBeUndefined();
        expect(recorded).toEqual([]);
      };
      if (scan === "over-limit") {
        await using crowded = await holdRollouts([shared], [], { extraDescriptors: OVER_SCAN_LIMIT });
        if (descriptorsOf(crowded.process.pid) <= OVER_SCAN_LIMIT) {
          throw new Error("the rival did not exceed the descriptor budget");
        }
        checkContention(crowded.process, {});
      } else {
        let competing: SeatProcess;
        {
          await using exited = await holdRollouts([shared]);
          competing = exited.process;
        }
        checkContention(competing, { harnessSessionId: "stale-pin" });
      }
    });
  },
);

/** Room past every table the test makes. */
const ROOMY_DESCRIPTORS = 65_536;

/** How many descriptors `pid` holds, as the host's facts read its table. */
function descriptorsOf(pid: number): number {
  const read = hostFacts().openFiles(pid, ROOMY_DESCRIPTORS);
  if (read.kind !== "known") {
    throw new Error(`${pid}'s descriptors could not be read: ${read.kind}`);
  }
  return read.value.descriptors;
}

test("an empty competing tree cannot exclude detached writers without a unique scope", async () => {
  await withAsyncHome(async (homeDir) => {
    const path = sharedRollout(homeDir);
    const flags = ["--new-flag", "resume", "--another-new-flag=value"];
    await using writer = await holdRollouts([path], flags);
    await using empty = await holdRollouts([]);
    const recorded: string[] = [];
    const adapter = adapterFor(
      homeDir,
      {
        "builder-a": { provider: "codex", workDir: WORK_DIR, process: writer.process },
        "builder-b": { provider: "codex", workDir: WORK_DIR, process: empty.process },
      },
      { recordsInto: recorded },
    );

    expect(writer.args).toEqual(flags);
    expect(adapter.locate(seatNamed("builder-a"))).toBeUndefined();
    expect(adapter.runningSession(seatNamed("builder-a"))).toBeUndefined();
    expect(recorded).toEqual([]);
  });
});

test("complete shared scans refuse two unbound runtime writers", async () => {
  await withAsyncHome(async (homeDir) => {
    const path = sharedRollout(homeDir);
    await using first = await holdRollouts([path]);
    await using second = await holdRollouts([path]);
    const recorded: string[] = [];
    const adapter = adapterFor(
      homeDir,
      {
        "builder-a": { provider: "codex", workDir: WORK_DIR, process: first.process },
        "builder-b": { provider: "codex", workDir: WORK_DIR, process: second.process },
      },
      { recordsInto: recorded },
    );

    expect(adapter.locate(seatNamed("builder-a"))).toBeUndefined();
    expect(adapter.locate(seatNamed("builder-b"))).toBeUndefined();
    expect(recorded).toEqual([]);
  });
});

test("an unreadable candidate descriptor cannot hide a competing writer", async () => {
  await withAsyncHome(async (homeDir) => {
    const root = codexRoot(homeDir);
    const path = sharedRollout(homeDir);
    const privateFolder = `${root}/2000/01/01`;
    mkdirSync(privateFolder, { recursive: true });
    const alias = `${privateFolder}/rollout-alias.jsonl`;
    linkSync(path, alias);
    await using first = await holdRollouts([path]);
    await using second = await holdRollouts([alias]);
    const recorded: string[] = [];
    const adapter = adapterFor(
      homeDir,
      {
        "builder-a": { provider: "codex", workDir: WORK_DIR, process: first.process },
        "builder-b": { provider: "codex", workDir: WORK_DIR, process: second.process },
      },
      { recordsInto: recorded },
    );
    chmodSync(privateFolder, 0);
    try {
      expect(() => statSync(alias)).toThrow();
      expect(adapter.locate(seatNamed("builder-a"))).toBeUndefined();
      expect(adapter.runningSession(seatNamed("builder-a"))).toBeUndefined();
      expect(recorded).toEqual([]);
    } finally {
      chmodSync(privateFolder, PRIVATE_DIRECTORY_MODE);
    }
  });
});

test("an incomplete own scan can still use uncontended start evidence without guessing unknown argv arity", async () => {
  await withAsyncHome(async (homeDir) => {
    const path = writeRollout({
      root: codexRoot(homeDir),
      sessionId: SESSION_ID,
      cwd: WORK_DIR,
      startedAtMs: PROCESS_START_MS,
    });
    await using writer = await holdRollouts([path], ["--future-arity", "resume"], {
      extraDescriptors: OVER_SCAN_LIMIT,
    });
    const processAtStart = { ...writer.process, startedAtMs: PROCESS_START_MS };
    const recorded: string[] = [];
    const adapter = adapterFor(
      homeDir,
      { "builder-a": { provider: "codex", workDir: WORK_DIR, process: processAtStart } },
      { recordsInto: recorded },
    );

    expect(adapter.locate(seatNamed("builder-a"))?.path).toBe(path);
    expect(recorded).toContain(`builder-a:${SESSION_ID}`);
  });
});
