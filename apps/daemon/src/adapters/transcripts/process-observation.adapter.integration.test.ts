import { expect, test } from "bun:test";
import { seatNamed } from "#kernel/_seat-names.ts";
import { hostFacts, hostObserver, processScopeFixture } from "./_process-scope-fixtures.ts";
import { withAsyncHome } from "./_transcript-locator-fixtures.ts";
import { codexRoot, detachedRollout, holdRollouts, writeRollout } from "./_transcript-rollouts.ts";
import type { ProcessObserver, ProcessOwner } from "./process-observation.adapter.ts";
import { createTranscriptAdapter } from "./transcript.adapter.ts";
import { resolveOwnedTranscriptLayout } from "./transcript-layout.adapter.ts";

function parentPidOf(pid: number): number {
  const read = hostFacts().fact(pid);
  if (read.kind !== "known") {
    throw new Error("the detached writer is not visible to the host");
  }
  return read.value.parent;
}

test("a unique seat scope includes a real writer outside the leader's descendant tree", async () => {
  await withAsyncHome(async (home) => {
    const path = writeRollout({
      root: codexRoot(home),
      sessionId: "detached-session",
      cwd: home,
      startedAtMs: Date.now(),
    });
    await using leader = await holdRollouts([]);
    await using detached = await detachedRollout(path);
    await using rival = await holdRollouts([]);
    expect(parentPidOf(detached.process.pid)).not.toBe(detached.parentPid);
    const scope = processScopeFixture([leader.process, detached.process]);
    const rivalScope = processScopeFixture([rival.process], {
      scope: "seatd-spawn-rival-unique456.scope",
      membership: scope.membership,
    });
    const rivalOwner = { ...rival.process, scope: rivalScope.scope };
    const owner = { ...leader.process, scope: scope.scope };
    const tree = hostObserver().writers(leader.process);
    expect(tree.kind === "complete" && tree.files.some((file) => file.path === path)).toBe(false);
    const snapshot = scope.observer.observe(owner, { isFresh: true });
    expect(snapshot.kind).toBe("known");
    if (snapshot.kind !== "known") {
      throw new Error(snapshot.reason);
    }
    expect(snapshot.coverage).toBe("scope");
    expect(snapshot.processes.map((entry) => entry.pid)).toContain(detached.process.pid);
    const adapter = createTranscriptAdapter({
      homeDir: home,
      processObserver: scope.observer,
      getDeclaration: () => ({ provider: "optional-json-profile", workDir: home }),
      layoutOf: () => ({ format: "dayFolders", roots: [codexRoot(home)] }),
      getProcess: () => owner,
      listSeatProcesses: () => [
        {
          seat: seatNamed("rival-owner"),
          process: rivalOwner,
          isRunning: true,
          place: { provider: "optional-json-profile", workDir: home },
        },
        {
          seat: seatNamed("detached-owner"),
          process: owner,
          isRunning: true,
          place: { provider: "optional-json-profile", workDir: home },
        },
      ],
    });
    const seat = seatNamed("detached-owner");
    expect(adapter.locate(seat)?.path).toBe(path);
    expect(adapter.runningSession(seat)?.sessionId).toBe("detached-session");
  });
});

test("uses the profile fallback root when the owned harness leaves its root empty", async () => {
  await withAsyncHome(async (home) => {
    const root = `${home}/fallback-rollouts`;
    const key = "SEATD_TEST_ROOT";
    const path = writeRollout({ root, sessionId: "fallback-root", cwd: home, startedAtMs: Date.now() });
    await using wrapper = await holdRollouts([path], [], {
      isWrapped: true,
      environment: { [key]: `${home}/launch-root` },
      childEnvironment: { [key]: "" },
    });
    const adapter = createTranscriptAdapter({
      homeDir: home,
      processObserver: hostObserver(),
      getDeclaration: () => ({ provider: "optional-json-profile", workDir: home }),
      layoutOf: () => ({ format: "dayFolders", roots: [`\${SEATD_TEST_ROOT:-${root}}`] }),
      getProcess: () => wrapper.process,
    });
    expect(adapter.locate(seatNamed("fallback-owner"))?.path).toBe(path);
  });
});

function directChildOf(observer: ProcessObserver, owner: ProcessOwner): { readonly pid: number } {
  const snapshot = observer.observe(owner, { isFresh: true });
  if (snapshot.kind !== "known") {
    throw new Error(snapshot.reason);
  }
  const leader = snapshot.processes.find((process) => process.pid === owner.pid);
  const [childPid] = leader?.children ?? [];
  if (leader === undefined || leader.children.length !== 1 || childPid === undefined) {
    throw new Error("the wrapper did not establish one child");
  }
  return { pid: childPid };
}

test("selects a wrapper child only from its live profile transcript, excludes a scope neighbor and rejects turnover", async () => {
  await withAsyncHome(async (home) => {
    const key = "SEATD_TEST_ROOT";
    const harnessRoot = `${home}/harness-root`;
    const path = writeRollout({
      root: harnessRoot,
      sessionId: "owned-child",
      cwd: home,
      startedAtMs: Date.now(),
    });
    await using wrapper = await holdRollouts([path], [], {
      isWrapped: true,
      environment: { [key]: `${home}/launch-root` },
      childEnvironment: { [key]: harnessRoot },
    });
    const child = directChildOf(hostObserver(), wrapper.process);
    await using neighbor = await holdRollouts([], [], { environment: { [key]: `${home}/neighbor-root` } });
    const scope = processScopeFixture([
      wrapper.process,
      { pid: child.pid, startedAtMs: wrapper.process.startedAtMs },
      neighbor.process,
    ]);
    const owner = { ...wrapper.process, scope: scope.scope };
    const layout = { format: "dayFolders" as const, roots: [`\${${key}}`] };
    const adapter = createTranscriptAdapter({
      homeDir: home,
      processObserver: scope.observer,
      getDeclaration: () => ({ provider: "optional-json-profile", workDir: home }),
      layoutOf: () => layout,
      getProcess: () => owner,
    });
    expect(adapter.locate(seatNamed("owned-child"))?.path).toBe(path);
    const resolved = resolveOwnedTranscriptLayout(layout, {
      homeDir: home,
      env: { [key]: `${home}/launch-root` },
      observer: scope.observer,
      owner,
    });
    if (resolved === undefined) {
      throw new Error("the wrapper child's transcript root was not resolved");
    }
    // The child now reads as another life of its pid, as a process that reused it would.
    scope.facts.restart(child.pid);
    expect(resolved.isCurrent()).toBe(false);
  });
});
