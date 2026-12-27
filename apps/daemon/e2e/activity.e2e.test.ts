import { afterEach, describe, expect, test } from "@seatd/host/_seated-tests";
import { createContainmentMembershipMemory } from "@seatd/host/containment-membership.memory";
import { createProcessFactsMemory } from "@seatd/host/process-facts.memory";
import type { StatusResult } from "@seatd/protocol/verb-results-status";
import { createBunTerminalAdapter } from "#adapters/bun-terminal/seat-launcher.adapter.ts";
import { alterableFacts } from "#adapters/transcripts/_process-scope-fixtures.ts";
import { createProcessObserver } from "#adapters/transcripts/process-observation.adapter.ts";
import { activityScope, blockedActivityServer } from "./_activity-scope.ts";
import { createCleanups } from "./_cleanups.ts";
import { type BootedDaemon, type BootOptions, bootDaemon, makeHome, unwrap } from "./_harness.ts";

const DEADLINE_MS = 5000;
const POLL_MS = 10;
const QUIET_MS = 3000;
const cleanups = createCleanups();
afterEach(cleanups.runAll);

async function statusWhen(
  daemon: BootedDaemon,
  seat: string,
  options: { accepts(status: StatusResult): boolean },
): Promise<StatusResult> {
  const deadline = Date.now() + DEADLINE_MS;
  let latest: StatusResult | undefined;
  while (Date.now() < deadline) {
    latest = unwrap(await daemon.host.status(seat));
    if (options.accepts(latest)) {
      return latest;
    }
    await Bun.sleep(POLL_MS);
  }
  throw new Error(`activity never settled: ${JSON.stringify(latest?.activity)}`);
}

function realDaemon(options: BootOptions = {}): Promise<BootedDaemon> {
  return cleanups.startDaemon({ ...options, launcher: createBunTerminalAdapter, clockStartMs: Date.now() });
}

describe("public activity from real seat processes", () => {
  test("silent CPU work remains working after the terminal quiet window", async () => {
    const daemon = await realDaemon();
    unwrap(
      await daemon.host.spawn({ seat: "cpu", provider: "/bin/sh", extraArgs: ["-c", "while :; do :; done"] }),
    );
    daemon.root.clock.advance(QUIET_MS);
    const status = await statusWhen(daemon, "cpu", {
      accepts: (read: StatusResult) => (read.activity?.evidence?.cpuDeltaTicks ?? 0) > 0,
    });
    expect(status.activity).toMatchObject({
      state: "working",
      source: "process",
      evidence: { state: "working", coverage: "tree" },
    });
    expect(status.activity?.lastOutputAt).toBeUndefined();
    expect(status.activity?.evidence?.uncertainties.length).toBeGreaterThan(0);
  });

  test("a quiet busy child wins over its parent's terminal read and a retained prompt", async () => {
    const daemon = await realDaemon({
      harnessProfiles: JSON.stringify([{ provider: "sh", executable: "sh", status: { idle: ["ready"] } }]),
    });
    unwrap(
      await daemon.host.spawn({
        seat: "child",
        provider: "/bin/sh",
        // The `read` blocks with no end, and bash 3.2, macOS `/bin/sh`, can hold a HUP or TERM that lands just before
        // it for as long as it blocks. The stop does not rely on the traps while this daemon has no terminal holder
        // and its seats run under no scope: the drain SIGKILLs the shell, and its death hangs up the terminal's
        // foreground group, which ends the child. Neither trap runs on that path. They are kept for an end that
        // signals instead: with a holder the drain hands the seats over and ends none, so whatever ends the shell
        // later by HUP or TERM depends on the trap, and a read with no end can hold it.
        extraArgs: [
          "-c",
          [
            "trap 'exit 0' HUP TERM",
            "(while :; do :; done) & child=$!",
            "trap 'kill \"$child\" 2>/dev/null' EXIT",
            "printf 'ready\\n'",
            "read -r line",
          ].join("\n"),
        ],
      }),
    );
    daemon.root.clock.advance(QUIET_MS);
    const status = await statusWhen(daemon, "child", {
      accepts: (read: StatusResult) =>
        (read.activity?.evidence?.processCount ?? 0) >= 2 &&
        (read.activity?.evidence?.cpuDeltaTicks ?? 0) > 0,
    });
    expect(status.activity).toMatchObject({ source: "process", evidence: { state: "working" } });
    expect(status.activity?.state).not.toBe("idle");
  });
});

describe("terminal waiting and process exit", () => {
  test("holder-off terminal reads and shell prompts retain explicit allocated-PTY uncertainty", async () => {
    const daemon = await realDaemon();
    unwrap(await daemon.host.spawn({ seat: "input", provider: "/bin/cat" }));
    const reading = await statusWhen(daemon, "input", {
      accepts: (read: StatusResult) =>
        read.activity?.evidence?.state === "unknown" && read.activity.evidence.cpuDeltaTicks === 0,
    });
    expect(reading.activity).toMatchObject({ source: "process", evidence: { terminalInputCount: 0 } });
    expect(reading.activity?.evidence?.uncertainties.join(" ")).toContain("allocated seat PTY");
    unwrap(await daemon.host.spawn({ seat: "prompt", provider: "/bin/sh" }));
    await statusWhen(daemon, "prompt", {
      accepts: (read: StatusResult) => read.activity?.lastOutputAt !== undefined,
    });
    daemon.root.clock.advance(QUIET_MS);
    const prompt = await statusWhen(daemon, "prompt", {
      accepts: (read: StatusResult) =>
        read.activity?.evidence?.state === "unknown" && read.activity.evidence.cpuDeltaTicks === 0,
    });
    expect(prompt.activity).toMatchObject({
      source: "process",
      evidence: { state: "unknown", terminalInputCount: 0 },
    });
  });

  test("sleeping alone leaves intent unknown with a compatible legacy projection, and exit is dead", async () => {
    const daemon = await realDaemon();
    unwrap(await daemon.host.spawn({ seat: "sleeping", provider: "/bin/sleep", extraArgs: ["60"] }));
    daemon.root.clock.advance(QUIET_MS);
    const sleeping = await statusWhen(daemon, "sleeping", {
      accepts: (read: StatusResult) =>
        read.activity?.evidence?.state === "unknown" && read.activity.evidence.cpuDeltaTicks === 0,
    });
    expect(sleeping.activity).toMatchObject({
      state: "working",
      evidence: { state: "unknown", processCount: 1 },
    });
    expect(sleeping.activity?.evidence?.reason).toContain("nonterminal");
    unwrap(await daemon.host.spawn({ seat: "exiting", provider: "/bin/sh", extraArgs: ["-c", "exit 7"] }));
    const exited = await statusWhen(daemon, "exiting", {
      accepts: (read: StatusResult) => read.activity?.evidence?.state === "dead",
    });
    expect(exited.process).toMatchObject({ hasExited: true, exitCode: 7 });
    expect(exited.activity).toMatchObject({ state: "dead", source: "process" });
  });
});

describe("quiet I/O work", () => {
  test("a child awaiting a network response behind an idle prompt is never idle", async () => {
    const daemon = await realDaemon({
      harnessProfiles: JSON.stringify([{ provider: "sh", executable: "sh", status: { idle: ["ready"] } }]),
    });
    const server = blockedActivityServer();
    cleanups.add(server.close);
    unwrap(
      await daemon.host.spawn({
        seat: "network",
        provider: "/bin/sh",
        extraArgs: ["-c", "printf 'ready\\n'; /usr/bin/curl --silent \"$1\"", "--", server.url],
      }),
    );
    await server.requested;
    await statusWhen(daemon, "network", {
      accepts: (read: StatusResult) => read.lastAssistant.text.includes("ready"),
    });
    daemon.root.clock.advance(QUIET_MS);
    const waiting = await statusWhen(daemon, "network", {
      accepts: (read: StatusResult) =>
        read.activity?.evidence?.cpuDeltaTicks === 0 && read.activity.evidence.state === "unknown",
    });
    expect(waiting.activity?.evidence?.processCount).toBeGreaterThanOrEqual(2);
    expect(waiting.activity?.evidence?.reason).toContain("nonterminal");
    expect(waiting.activity?.state).not.toBe("idle");
  });
});

describe("uncertain process observations on public status", () => {
  test("a process edge that answers nothing stays explicit instead of interpreting silence as idle", async () => {
    const home = await makeHome();
    cleanups.add(home.remove);
    const daemon = await bootDaemon(home, {
      launcher: createBunTerminalAdapter,
      // A table that holds no process: the seat's leader is never there to read.
      processObserver: createProcessObserver({
        facts: createProcessFactsMemory(),
        membership: createContainmentMembershipMemory(),
      }),
      clockStartMs: Date.now(),
    });
    cleanups.add(() => daemon.stop().then(() => undefined));
    unwrap(await daemon.host.spawn({ seat: "unreadable", provider: "/bin/sleep", extraArgs: ["60"] }));
    daemon.root.clock.advance(QUIET_MS);
    const status = unwrap(await daemon.host.status("unreadable"));
    expect(status.activity).toMatchObject({
      state: "working",
      evidence: { state: "unknown", coverage: "unknown" },
    });
    expect(status.activity?.evidence?.uncertainties.length).toBeGreaterThan(0);
  });

  test("a changed PID start identity cannot become idle or be blessed by a later poll", async () => {
    const home = await makeHome();
    cleanups.add(home.remove);
    const facts = alterableFacts();
    const daemon = await bootDaemon(home, {
      launcher: createBunTerminalAdapter,
      processObserver: createProcessObserver({ facts, membership: createContainmentMembershipMemory() }),
      clockStartMs: Date.now(),
    });
    cleanups.add(() => daemon.stop().then(() => undefined));
    const { pid } = unwrap(
      await daemon.host.spawn({ seat: "identity", provider: "/bin/sleep", extraArgs: ["60"] }),
    );
    await statusWhen(daemon, "identity", {
      accepts: (read: StatusResult) => read.activity?.evidence?.coverage === "tree",
    });
    // The pid now reads with another start, as the same numeric pid reused by a different process would.
    facts.restart(pid);
    const changed = await statusWhen(daemon, "identity", {
      accepts: (read: StatusResult) => read.activity?.evidence?.coverage === "unknown",
    });
    expect(changed.activity?.evidence?.uncertainties.join(" ")).toContain("identity");
    const later = await statusWhen(daemon, "identity", {
      accepts: (read: StatusResult) =>
        (read.activity?.evidence?.sampledAt ?? 0) > (changed.activity?.evidence?.sampledAt ?? 0),
    });
    expect(later.activity?.evidence?.state).toBe("unknown");
  });
});

test("a scoped leader waiting on a network response cannot turn a retained prompt into idle", async () => {
  const home = await makeHome();
  cleanups.add(home.remove);
  const scope = activityScope();
  const daemon = await bootDaemon(home, {
    ...scope.options,
    clockStartMs: Date.now(),
    harnessProfiles: JSON.stringify([{ provider: "sh", executable: "sh", status: { idle: ["ready"] } }]),
  });
  cleanups.add(() => daemon.stop().then(() => undefined));
  const server = blockedActivityServer();
  cleanups.add(server.close);
  const { pid } = unwrap(
    await daemon.host.spawn({
      seat: "leader-network",
      provider: "/bin/sh",
      extraArgs: ["-c", "printf 'ready\\n'; exec /usr/bin/curl --silent \"$1\"", "--", server.url],
    }),
  );
  scope.configure(pid);
  await server.requested;
  await statusWhen(daemon, "leader-network", {
    accepts: (read: StatusResult) =>
      read.lastAssistant.text.includes("ready") && read.activity?.evidence?.coverage === "scope",
  });
  daemon.root.clock.advance(QUIET_MS);
  const waiting = await statusWhen(daemon, "leader-network", {
    accepts: (read: StatusResult) =>
      read.activity?.evidence?.cpuDeltaTicks === 0 && read.activity.evidence.state === "unknown",
  });
  expect(waiting.activity).toMatchObject({
    state: "working",
    evidence: { state: "unknown", coverage: "scope", processCount: 1, terminalInputCount: 0 },
  });
});

test("a holder-off scoped terminal read cannot certify a retained idle prompt", async () => {
  const home = await makeHome();
  cleanups.add(home.remove);
  const scope = activityScope();
  const daemon = await bootDaemon(home, {
    ...scope.options,
    clockStartMs: Date.now(),
    harnessProfiles: JSON.stringify([{ provider: "sh", executable: "sh", status: { idle: ["ready"] } }]),
  });
  cleanups.add(() => daemon.stop().then(() => undefined));
  const { pid } = unwrap(
    await daemon.host.spawn({
      seat: "confirmed-idle",
      provider: "/bin/sh",
      extraArgs: ["-c", "printf 'ready\\n'; read -r input"],
    }),
  );
  scope.configure(pid);
  await statusWhen(daemon, "confirmed-idle", {
    accepts: (read: StatusResult) => read.lastAssistant.text.includes("ready"),
  });
  daemon.root.clock.advance(QUIET_MS);
  const quiet = await statusWhen(daemon, "confirmed-idle", {
    accepts: (read: StatusResult) =>
      read.activity?.evidence?.state === "unknown" && read.activity.evidence.cpuDeltaTicks === 0,
  });
  expect(quiet.activity).toMatchObject({
    state: "working",
    source: "process",
    evidence: { state: "unknown", coverage: "scope", processCount: 1, terminalInputCount: 0 },
  });
  expect(quiet.activity?.evidence?.uncertainties.join(" ")).toContain("allocated seat PTY");
});
