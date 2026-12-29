import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { readFleetReply } from "@seatd/protocol/fleet";
import { TASK_KEYS } from "@seatd/protocol/task-signals";
import { createBunTerminalAdapter } from "#adapters/bun-terminal/seat-launcher.adapter.ts";
import { realPathOf } from "#adapters/host-files/root-folder.adapter.ts";
import { awaitValue } from "./_awaits.ts";
import { LONG_TEST_TIMEOUT_MS, seatdAt } from "./_cli.ts";
import { claim, meterScene, seat } from "./_fleet-meter.ts";
import { type BootedDaemon, drive, unwrap } from "./_harness.ts";
import { cleanups, cli, enable, fleet, SEAT } from "./_task-signals.ts";

afterEach(cleanups.runAll);

function terminal(): Promise<BootedDaemon> {
  return cleanups.startDaemon({
    launcher: createBunTerminalAdapter,
    clockStartMs: Date.now(),
    taskSignalStallMs: 100,
  });
}

const envelope = [
  "episode_id",
  "event_id",
  "kind",
  "provenance",
  "role",
  "source",
  "task_id",
  "timestamp_ms",
];

for (const [command, status] of [
  ["exec sh -c 'exit 42'", { termination: "nonzero", [TASK_KEYS.exitCode]: 42 }],
  ["kill -TERM $$", { termination: "signaled", [TASK_KEYS.exitSignal]: "SIGTERM" }],
] as const) {
  test(
    `a waiting JSONL reader gets ${status.termination} and a clean v1 closing fact together`,
    async () => {
      const daemon = await terminal();
      const { host, root, home } = daemon;
      // Gate the real shell on input so consent and the reader both precede the exit.
      const { token } = unwrap(
        await host.spawn({
          seat: SEAT,
          provider: "sh",
          extraArgs: ["-c", `printf 'private-terminal\\n'; read -r line; ${command}`],
        }),
      );
      // Finish the spawn's zero-delay socket reconciliation before measuring reader timers.
      root.clock.advance(0);
      const { id, first } = await enable(daemon, SEAT, "--extended");
      const baseline = root.clock.pendingTimers;
      const waiting = seatdAt(home.rootDir, [
        "task-signals",
        SEAT,
        "events",
        id,
        first,
        "--jsonl",
        "--timeout",
        "30s",
      ]);
      await awaitValue(daemon, () => root.clock.pendingTimers > baseline || undefined, {
        what: "the reader connection",
      });
      expect((await cli(daemon, SEAT, "events", id)).ok).toBe(true);
      unwrap(await host.write({ seat: SEAT, bytes: "private-input\n" }));
      const run = await drive(root, waiting);
      expect(run.exitCode).toBe(0);
      expect(run.stderr).toBe("");
      const events = run.stdout
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(events).toMatchObject([
        { kind: "exit_status", provenance: "observed", ...status },
        { kind: "seat_exited", provenance: "observed" },
      ]);
      expect(new Set(Object.keys(events[1]))).toEqual(new Set(envelope));
      for (const privateValue of ["private-", token, home.dir, command]) {
        expect(run.stdout).not.toContain(privateValue);
      }
      expect((await cli(daemon, SEAT, "events", id)).ok).toBe(false);
    },
    LONG_TEST_TIMEOUT_MS,
  );
}

// Use a profile's live record so these are real status observations even on hosts where the
// kernel cannot establish input readiness. Nothing from the record belongs in the output.
async function activitySeat(daemon: BootedDaemon): Promise<(status: string) => Promise<void>> {
  const { home, root, host } = daemon;
  const workDir = realPathOf(home.dir);
  const recordsDir = `${workDir}/private-records`;
  const record = {
    timestamp: "statusUpdatedAt",
    rules: ["idle", "working", "waiting"].map((state) => ({ state, match: { status: state } })),
  };
  await Bun.write(`${home.providerBinDir}/claude`, "#!/bin/sh\nprintf 'private-output\\n'\nexec cat\n");
  await Bun.write(
    root.config.harnessProfilesPath,
    JSON.stringify([
      { provider: "claude", transcripts: { recordsDir, projectsDir: workDir }, status: { record } },
    ]),
  );
  await root.signals.reload();
  const sessionId = "private-session";
  unwrap(await host.declare({ seat: SEAT, provider: "claude", workDir, harnessSessionId: sessionId }));
  const { pid } = unwrap(await host.spawn({ seat: SEAT, provider: "claude", workDir }));
  const startedAt = root.clock.now();
  return async (status: string): Promise<void> => {
    const fields = { pid, sessionId, cwd: workDir, startedAt, statusUpdatedAt: root.clock.now(), status };
    await Bun.write(`${recordsDir}/${pid}.json`, JSON.stringify(fields));
    expect(unwrap(await host.status(SEAT)).activity).toMatchObject({ state: status, source: "profile" });
  };
}

test(
  "status samples report one wait per transition and one stall per quiet stretch",
  async () => {
    const daemon = await terminal();
    const read = await activitySeat(daemon);
    const { id } = await enable(daemon, SEAT, "--extended");
    const threshold = 100;
    await read("waiting");
    await read("waiting");
    await read("idle");
    daemon.root.clock.advance(threshold - 1);
    await read("idle");
    daemon.root.clock.advance(1);
    await read("idle");
    await read("idle");
    await read("working");
    await read("waiting");
    await read("idle");
    daemon.root.clock.advance(threshold);
    await read("idle");
    const window = (await cli(daemon, SEAT, "events", id)).result;
    const wait = { kind: "permission_wait", [TASK_KEYS.waitKind]: "waiting" };
    const stall = { kind: "stall_detected", [TASK_KEYS.idleMs]: threshold };
    expect(window).toMatchObject({ events: [{ kind: "seat_live" }, wait, stall, wait, stall] });
    expect(JSON.stringify(window)).not.toContain("private-");
    expect(JSON.stringify(window)).not.toContain(daemon.home.dir);
  },
  LONG_TEST_TIMEOUT_MS,
);

test("a pipe meter crosses a budget once, even when work, dispatch and retry hit the same cap", async () => {
  const { daemon, task, sample } = await meterScene(cleanups);
  const { id } = await enable(daemon, seat, "--extended");
  const target = { id: "private-ledger-task", attempt: 1 };
  await task({ ...claim, id: target.id, budgetTokens: 5 });
  await sample({ results: 0, isTurnOpen: true, tokens: 0, approvals: 1, questions: 1 });
  await sample({ results: 1, isTurnOpen: false, tokens: 5 });
  const window = async (): Promise<unknown> => (await cli(daemon, seat, "events", id)).result;
  const signals = [
    { kind: "seat_live" },
    { kind: "permission_wait", [TASK_KEYS.waitKind]: "approval" },
    { kind: "permission_wait", [TASK_KEYS.waitKind]: "question" },
    { kind: "budget_exceeded", tokens: 5, [TASK_KEYS.budgetTokens]: 5 },
  ];
  expect(await window()).toMatchObject({ events: signals });
  for (const action of [{ action: "work" }, { action: "dispatch", text: "private-brief" }]) {
    expect(
      (await daemon.host.call("fleet", { args: { ...target, ...action }, read: readFleetReply })).ok,
    ).toBe(false);
  }
  await task({ action: "fail", ...target, reason: "private-failure" });
  expect((await fleet(daemon, "retry", target.id, "1", seat)).ok).toBe(false);
  expect(await window()).toMatchObject({ events: [...signals, { kind: "verifier", result: "fail" }] });
  await task({ action: "approve-budget", ...target, budgetTokens: 8 });
  await task({ action: "retry", ...target, seat });
  await sample({ results: 1, isTurnOpen: true, tokens: 5 });
  await sample({ results: 2, isTurnOpen: false, tokens: 9 });
  expect(await window()).toMatchObject({
    events: [
      ...signals,
      { kind: "verifier" },
      { kind: "retry" },
      { kind: "budget_exceeded", tokens: 9, [TASK_KEYS.budgetTokens]: 8 },
    ],
  });
});
