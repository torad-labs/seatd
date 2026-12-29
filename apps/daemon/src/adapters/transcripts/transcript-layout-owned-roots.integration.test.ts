import { expect, test } from "bun:test";
import { seatNamed } from "#kernel/_seat-names.ts";
import { hostObserver, processScopeFixture } from "./_process-scope-fixtures.ts";
import { claudeTranscriptPath, withAsyncHome, writeFile } from "./_transcript-locator-fixtures.ts";
import { holdRollouts, writeRollout } from "./_transcript-rollouts.ts";
import type { ProcessObserver, ProcessOwner } from "./process-observation.adapter.ts";
import { createTranscriptAdapter } from "./transcript.adapter.ts";

const ROOT_KEY = "SEATD_TEST_ROOT";
/** More than the bounded scanner can inspect, without changing its production budget. */
const OVER_DESCRIPTOR_BUDGET = 4097;

function directChildOf(observer: ProcessObserver, owner: ProcessOwner): { readonly pid: number } {
  const observation = observer.observe(owner, { isFresh: true });
  if (observation.kind !== "known") {
    throw new Error(observation.reason);
  }
  const leader = observation.processes.find((process) => process.pid === owner.pid);
  const [pid] = leader?.children ?? [];
  if (leader === undefined || leader.children.length !== 1 || pid === undefined) {
    throw new Error("the wrapper did not establish one child");
  }
  return { pid };
}

test.each([false, true])(
  "refuses unavailable descriptor evidence instead of a launch-root fallback (wrapped: %s)",
  async (isWrapped) => {
    await withAsyncHome(async (home) => {
      const launchRoot = `${home}/launch-root`;
      const path = writeRollout({
        root: launchRoot,
        sessionId: "launch-root",
        cwd: home,
        startedAtMs: Date.now(),
      });
      await using harness = await holdRollouts([path], [], {
        isWrapped,
        extraDescriptors: OVER_DESCRIPTOR_BUDGET,
        environment: { [ROOT_KEY]: launchRoot },
      });
      const observer = hostObserver();
      expect(observer.writers(harness.process, { isFresh: true }).kind).toBe("unknown");
      const adapter = createTranscriptAdapter({
        homeDir: home,
        processObserver: observer,
        getDeclaration: () => ({
          provider: "optional-json-profile",
          workDir: home,
          harnessSessionId: "launch-root",
        }),
        layoutOf: () => ({ format: "dayFolders", roots: [`\${${ROOT_KEY}}`] }),
        getProcess: () => harness.process,
      });
      expect(adapter.locate(seatNamed("unknown-descriptors"))).toBeUndefined();
    });
  },
);

test("refuses ambiguous child transcript roots instead of using the launch root", async () => {
  await withAsyncHome(async (home) => {
    const launchRoot = `${home}/launch-root`;
    const first = writeRollout({
      root: `${home}/first-root`,
      sessionId: "first",
      cwd: home,
      startedAtMs: Date.now(),
    });
    const second = writeRollout({
      root: `${home}/second-root`,
      sessionId: "second",
      cwd: home,
      startedAtMs: Date.now(),
    });
    writeRollout({ root: launchRoot, sessionId: "launch-root", cwd: home, startedAtMs: Date.now() });
    await using conflict = await holdRollouts([], [], {
      environment: { [ROOT_KEY]: launchRoot },
      evidenceChildren: [
        { paths: [first], environment: { [ROOT_KEY]: `${home}/first-root` } },
        { paths: [second], environment: { [ROOT_KEY]: `${home}/second-root` } },
      ],
    });
    const observer = hostObserver();
    const scan = observer.writers(conflict.process);
    if (scan.kind !== "complete") {
      throw new Error("the conflicting writers were not observable");
    }
    expect(scan.files.map((file) => file.path)).toEqual(expect.arrayContaining([first, second]));
    const adapter = createTranscriptAdapter({
      homeDir: home,
      processObserver: observer,
      getDeclaration: () => ({
        provider: "optional-json-profile",
        workDir: home,
        harnessSessionId: "launch-root",
      }),
      layoutOf: () => ({ format: "dayFolders", roots: [`\${${ROOT_KEY}}`] }),
      getProcess: () => conflict.process,
    });
    expect(adapter.locate(seatNamed("ambiguous-root"))).toBeUndefined();
  });
});

test("refuses an unreadable evidenced child root instead of using the launch root", async () => {
  await withAsyncHome(async (home) => {
    const launchRoot = `${home}/launch-root`;
    writeRollout({ root: launchRoot, sessionId: "launch-root", cwd: home, startedAtMs: Date.now() });
    const harnessRoot = `${home}/harness-root`;
    const path = writeRollout({
      root: harnessRoot,
      sessionId: "owned-child",
      cwd: home,
      startedAtMs: Date.now(),
    });
    await using wrapper = await holdRollouts([path], [], {
      isWrapped: true,
      environment: { [ROOT_KEY]: launchRoot },
      childEnvironment: { [ROOT_KEY]: harnessRoot },
    });
    const child = directChildOf(hostObserver(), wrapper.process);
    const scope = processScopeFixture([
      wrapper.process,
      { pid: child.pid, startedAtMs: wrapper.process.startedAtMs },
    ]);
    scope.facts.refuse(child.pid, "environment");
    const adapter = createTranscriptAdapter({
      homeDir: home,
      processObserver: scope.observer,
      getDeclaration: () => ({
        provider: "optional-json-profile",
        workDir: home,
        harnessSessionId: "launch-root",
      }),
      layoutOf: () => ({ format: "dayFolders", roots: [`\${${ROOT_KEY}}`] }),
      getProcess: () => ({ ...wrapper.process, scope: scope.scope }),
    });
    expect(adapter.locate(seatNamed("unreadable-root"))).toBeUndefined();
  });
});

test("a tool child whose environment the host does not show leaves a process-record launch its own root", async () => {
  await withAsyncHome(async (home) => {
    const launchRoot = `${home}/launch-root`;
    const transcript = claudeTranscriptPath(launchRoot, home, "launch-root");
    writeFile(transcript, "");
    await using harness = await holdRollouts([], [], {
      toolChildren: 1,
      environment: { [ROOT_KEY]: launchRoot },
    });
    const tool = directChildOf(hostObserver(), harness.process);
    const scope = processScopeFixture([
      harness.process,
      { pid: tool.pid, startedAtMs: harness.process.startedAtMs },
    ]);
    // As macOS shows no other process the environment of its own binaries, which a harness runs as its tools.
    scope.facts.refuse(tool.pid, "environment");
    const adapter = createTranscriptAdapter({
      homeDir: home,
      processObserver: scope.observer,
      getDeclaration: () => ({
        provider: "configured-records",
        workDir: home,
        harnessSessionId: "launch-root",
      }),
      layoutOf: () => ({
        format: "processRecords",
        recordsDir: `\${${ROOT_KEY}}/.claude/sessions`,
        projectsDir: `\${${ROOT_KEY}}/.claude/projects`,
        pidField: "pid",
        procStartField: "procStart",
      }),
      getLaunchEnv: () => ({ [ROOT_KEY]: launchRoot }),
      getProcess: () => ({ ...harness.process, scope: scope.scope }),
    });
    expect(adapter.locate(seatNamed("hidden-tool"))?.path).toBe(transcript);
  });
});
