import { expect, test } from "bun:test";
import { linkSync, mkdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { seatNamed } from "#kernel/_seat-names.ts";
import { hostFacts, processScopeFixture } from "./_process-scope-fixtures.ts";
import { adapterFor, ROLLOUTS_BESIDE_CODEX, withAsyncHome } from "./_transcript-locator-fixtures.ts";
import { PROCESS_START_MS } from "./_transcript-moments.ts";
import { codexRoot, holdRollouts, writeRollout } from "./_transcript-rollouts.ts";

const WORK_DIR = "/work/profiled-wrapper";
const SESSION_ID = "child-session";
const OVER_DESCRIPTOR_BUDGET = 4097;
/** Room past every table the test makes. */
const ROOMY_DESCRIPTORS = 65_536;
const OVER_PROCESS_BUDGET = 64;
const THREE_WRAPPERS = 3;

test("a waiting wrapper links its child's rollout even when it predates the wrapper", async () => {
  await withAsyncHome(async (homeDir) => {
    const path = writeRollout({
      root: codexRoot(homeDir),
      sessionId: SESSION_ID,
      cwd: WORK_DIR,
      startedAtMs: PROCESS_START_MS,
    });
    const args = ["--unknown-value", "resume", "--unknown-switch", SESSION_ID];
    await using wrapper = await holdRollouts([path], args, {
      isWrapped: true,
      wrapperDepth: THREE_WRAPPERS,
    });
    const recorded: string[] = [];
    const adapter = adapterFor(
      homeDir,
      {
        wrapped: { provider: ROLLOUTS_BESIDE_CODEX, workDir: WORK_DIR, process: wrapper.process },
      },
      { recordsInto: recorded },
    );

    const facts = hostFacts();
    const leaderFiles = facts.openFiles(wrapper.process.pid, ROOMY_DESCRIPTORS);
    const written = statSync(path);
    expect(leaderFiles.kind).toBe("known");
    expect(
      leaderFiles.kind === "known" &&
        leaderFiles.value.files.some((file) => file.inode === BigInt(written.ino)),
    ).toBe(false);
    const children = facts.children(wrapper.process.pid);
    expect(children.kind === "known" && children.value.length > 0).toBe(true);
    expect(wrapper.args).toEqual(args);
    expect(adapter.locate(seatNamed("wrapped"))?.path).toBe(path);
    expect(adapter.runningSession(seatNamed("wrapped"))).toEqual({
      sessionId: SESSION_ID,
      process: wrapper.process,
    });
    expect(recorded).toContain(`wrapped:${SESSION_ID}`);
  });
});

test("a profiled waiting wrapper's unbound child contends with a direct writer", async () => {
  await withAsyncHome(async (homeDir) => {
    const path = writeRollout({
      root: codexRoot(homeDir),
      sessionId: SESSION_ID,
      cwd: WORK_DIR,
      startedAtMs: Date.now(),
    });
    await using direct = await holdRollouts([path]);
    await using wrapper = await holdRollouts([path], [], { isWrapped: true });
    const recorded: string[] = [];
    const adapter = adapterFor(
      homeDir,
      {
        direct: { provider: "codex", workDir: WORK_DIR, process: direct.process },
        wrapped: { provider: ROLLOUTS_BESIDE_CODEX, workDir: WORK_DIR, process: wrapper.process },
      },
      { recordsInto: recorded },
    );

    expect(adapter.locate(seatNamed("direct"))).toBeUndefined();
    expect(adapter.locate(seatNamed("wrapped"))).toBeUndefined();
    expect(adapter.runningSession(seatNamed("direct"))).toBeUndefined();
    expect(recorded).toEqual([]);
  });
});

for (const budget of ["descriptors", "processes"]) {
  test(`an incomplete child scan at the ${budget} budget cannot exclude a competing wrapper`, async () => {
    await withAsyncHome(async (homeDir) => {
      const path = writeRollout({
        root: codexRoot(homeDir),
        sessionId: SESSION_ID,
        cwd: WORK_DIR,
        startedAtMs: Date.now(),
      });
      await using direct = await holdRollouts([path]);
      const options: { isWrapped: boolean; extraDescriptors?: number; extraChildren?: number } = {
        isWrapped: true,
      };
      if (budget === "descriptors") {
        options.extraDescriptors = OVER_DESCRIPTOR_BUDGET;
      } else {
        options.extraChildren = OVER_PROCESS_BUDGET;
      }
      await using wrapper = await holdRollouts([path], [], options);
      const recorded: string[] = [];
      const adapter = adapterFor(
        homeDir,
        {
          direct: { provider: "codex", workDir: WORK_DIR, process: direct.process },
          wrapped: { provider: ROLLOUTS_BESIDE_CODEX, workDir: WORK_DIR, process: wrapper.process },
        },
        { recordsInto: recorded },
      );

      expect(adapter.locate(seatNamed("direct"))).toBeUndefined();
      expect(adapter.locate(seatNamed("wrapped"))).toBeUndefined();
      expect(recorded).toEqual([]);
    });
  });
}

test.each([
  { alias: "rollout-aliased.jsonl", isWrapped: false },
  { alias: "current.jsonl", isWrapped: true },
])(
  "a writer of $alias still contends after unlink and replacement outside the roots",
  async ({ alias, isWrapped }) => {
    await withAsyncHome(async (homeDir) => {
      const path = writeRollout({
        root: codexRoot(homeDir),
        sessionId: SESSION_ID,
        cwd: WORK_DIR,
        startedAtMs: Date.now(),
      });
      const folder = `${homeDir}/aliases/2000/01/01`;
      mkdirSync(folder, { recursive: true });
      const aliasPath = `${folder}/${alias}`;
      linkSync(path, aliasPath);
      await using direct = await holdRollouts([path]);
      await using other = await holdRollouts([aliasPath], [], { isWrapped });
      const children = hostFacts().children(other.process.pid);
      if (children.kind !== "known") {
        throw new Error("the competing writer's tree is not visible");
      }
      const members = [other.process, ...children.value.map((pid) => ({ ...other.process, pid }))];

      function expectContended(): void {
        // Use a fresh, complete scope: neither a cached scan nor incomplete tree coverage can explain refusal.
        const scope = processScopeFixture(members);
        const recorded: string[] = [];
        const adapter = adapterFor(
          homeDir,
          {
            direct: { provider: "codex", workDir: WORK_DIR, process: direct.process },
            other: {
              provider: ROLLOUTS_BESIDE_CODEX,
              workDir: WORK_DIR,
              process: { ...other.process, scope: scope.scope },
            },
          },
          { recordsInto: recorded, processObserver: scope.observer },
        );
        expect(adapter.locate(seatNamed("direct"))).toBeUndefined();
        expect(adapter.runningSession(seatNamed("direct"))).toBeUndefined();
        expect(recorded).toEqual([]);
      }

      expectContended();
      unlinkSync(aliasPath);
      expectContended();
      writeFileSync(aliasPath, "different file at the old alias path\n");
      expect(statSync(aliasPath).ino).not.toBe(statSync(path).ino);
      expectContended();
    });
  },
);
