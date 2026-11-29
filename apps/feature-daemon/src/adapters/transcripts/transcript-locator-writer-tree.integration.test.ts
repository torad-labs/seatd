import { expect, test } from "bun:test";
import { linkSync, mkdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { hostFacts } from "./_process-scope-fixtures.ts";
import {
  adapterFor,
  ROLLOUTS_BESIDE_CODEX,
  seatNamed,
  withAsyncHome,
} from "./_transcript-locator-fixtures.ts";
import { PROCESS_START_MS } from "./_transcript-moments.ts";
import { codexRoot, holdRollouts, writeRollout } from "./_transcript-rollouts.ts";

const WORK_DIR = "/work/profiled-wrapper";
const SESSION_ID = "child-session";
const OVER_DESCRIPTOR_BUDGET = 4097;
/** Room past every table the test makes. */
const ROOMY_DESCRIPTORS = 65_536;
const OVER_PROCESS_BUDGET = 64;
const THREE_WRAPPERS = 3;

for (const created of ["fresh", "resumed"]) {
  test(`a profiled waiting wrapper links its ${created} child's unique rollout without interpreting flags`, async () => {
    await withAsyncHome(async (homeDir) => {
      let startedAtMs = Date.now();
      if (created === "resumed") {
        startedAtMs = PROCESS_START_MS;
      }
      const path = writeRollout({
        root: codexRoot(homeDir),
        sessionId: SESSION_ID,
        cwd: WORK_DIR,
        startedAtMs,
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
}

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

for (const isWrapped of [false, true]) {
  for (const alias of ["arbitrary", "unlinked-rollout", "unlinked-arbitrary", "unlinked-replaced"]) {
    test(`a ${alias} writable alias held by wrapped=${String(isWrapped)} still contends by inode`, async () => {
      await withAsyncHome(async (homeDir) => {
        const path = writeRollout({
          root: codexRoot(homeDir),
          sessionId: SESSION_ID,
          cwd: WORK_DIR,
          startedAtMs: Date.now(),
        });
        const folder = `${homeDir}/aliases/2000/01/01`;
        mkdirSync(folder, { recursive: true });
        let aliasPath = `${folder}/current.jsonl`;
        if (alias === "unlinked-rollout") {
          aliasPath = `${folder}/rollout-aliased.jsonl`;
        }
        linkSync(path, aliasPath);
        await using direct = await holdRollouts([path]);
        await using other = await holdRollouts([aliasPath], [], { isWrapped });
        if (alias !== "arbitrary") {
          unlinkSync(aliasPath);
        }
        if (alias === "unlinked-replaced") {
          // Pathname stat now sees a different inode while the old descriptor still writes the candidate.
          writeFileSync(aliasPath, "different file at the old alias path\n");
        }
        const recorded: string[] = [];
        const adapter = adapterFor(
          homeDir,
          {
            direct: { provider: "codex", workDir: WORK_DIR, process: direct.process },
            other: { provider: ROLLOUTS_BESIDE_CODEX, workDir: WORK_DIR, process: other.process },
          },
          { recordsInto: recorded },
        );

        expect(adapter.locate(seatNamed("direct"))).toBeUndefined();
        expect(adapter.runningSession(seatNamed("direct"))).toBeUndefined();
        expect(recorded).toEqual([]);
      });
    });
  }
}
