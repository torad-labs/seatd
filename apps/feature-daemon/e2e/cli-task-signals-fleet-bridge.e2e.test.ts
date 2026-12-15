import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { readFleetReply } from "@seatd/protocol/fleet";
import { TASK_KEYS } from "@seatd/protocol/task-signals";
import { realPathOf } from "#adapters/host-files/_real-path.ts";
import { type JsonReply, jsonOf, LONG_TEST_TIMEOUT_MS, seatdAt } from "./_cli.ts";
import { claim, meterScene, seat } from "./_fleet-meter.ts";
import { type BootedDaemon, unwrap } from "./_harness.ts";
import { cleanups, cli, enable, SEAT } from "./_task-signals.ts";

afterEach(cleanups.runAll);

const digestPattern = /^[0-9a-f]{64}$/u;
const privateId = "private-ledger-task";

async function fleet(daemon: BootedDaemon, ...args: string[]): Promise<JsonReply> {
  const run = await seatdAt(daemon.home.rootDir, ["fleet", ...args, "--json"]);
  expect(run.stderr).toBe("");
  return jsonOf(run);
}

function git(repo: string, ...args: string[]): string {
  const result = Bun.spawnSync(
    ["git", "-c", "user.name=fixture", "-c", "user.email=test@example.invalid", ...args],
    {
      cwd: repo,
      env: Object.fromEntries([
        ["PATH", "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin"],
        ["GIT_CONFIG_NOSYSTEM", "1"],
        ["GIT_CONFIG_GLOBAL", "/dev/null"],
      ]),
    },
  );
  if (result.exitCode !== 0) {
    throw new Error(result.stderr.toString());
  }
  return result.stdout.toString().trim();
}

async function repository(
  dir: string,
): Promise<{ repo: string; commit: string; pass: string; fail: string }> {
  const root = realPathOf(dir);
  const repo = `${root}/private-repo`;
  await Bun.write(`${repo}/private-filename`, "private-diff");
  git(repo, "init", "--quiet");
  git(repo, "add", "private-filename");
  git(repo, "commit", "-qm", "private-commit");
  const pass = `${root}/private-pass`;
  const fail = `${root}/private-fail`;
  await Bun.write(pass, "#!/bin/sh\nexit 0\n");
  await Bun.write(fail, "#!/bin/sh\nexit 1\n");
  expect(await Bun.spawn(["chmod", "700", pass, fail]).exited).toBe(0);
  return { repo, commit: git(repo, "rev-parse", "HEAD"), pass, fail };
}

async function assigned(daemon: BootedDaemon): Promise<string> {
  const { token } = unwrap(await daemon.host.spawn({ seat: SEAT, provider: "sh" }));
  expect(await fleet(daemon, "assign", privateId, SEAT, "private-goal", "private-criteria")).toMatchObject({
    ok: true,
    result: { task: { state: "assigned" } },
  });
  return token;
}

test(
  "a failed check is evidence, not a rejection; only a passing check changes the report",
  async () => {
    const daemon = await cleanups.startDaemon();
    const { repo, commit, pass, fail } = await repository(daemon.home.dir);
    const token = await assigned(daemon);
    const { id } = await enable(daemon, SEAT);
    const target = [privateId, "1"];
    const reported = await fleet(daemon, "report", ...target, commit);
    expect(reported).toMatchObject({ ok: true, result: { task: { state: "reported" } } });
    const review = ["review", ...target, "--repo", repo, "--check"];
    const failed = await fleet(daemon, ...review, fail);
    expect(failed).toMatchObject({ ok: false, error: "REVIEW_FAILED", result: { check: { exitCode: 1 } } });
    expect((await fleet(daemon, "show", ...target)).result).toEqual(reported.result);
    const passed = await fleet(daemon, ...review, pass);
    expect(passed).toMatchObject({ ok: true, result: { task: { state: "verified" } } });
    expect((await fleet(daemon, ...review, pass)).ok).toBe(true);
    const run = await seatdAt(daemon.home.rootDir, ["task-signals", SEAT, "events", id, "--jsonl"]);
    expect(run.exitCode).toBe(0);
    expect(run.stderr).toBe("");
    const events = run.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const verifier = { kind: "verifier", provenance: "reported", [TASK_KEYS.checkCommit]: commit };
    expect(events).toMatchObject([
      { kind: "seat_live" },
      { kind: "completion", provenance: "reported" },
      {
        ...verifier,
        result: "fail",
        [TASK_KEYS.checkExitCode]: 1,
        [TASK_KEYS.checkDigest]: expect.stringMatching(digestPattern),
      },
      {
        ...verifier,
        result: "pass",
        [TASK_KEYS.checkExitCode]: 0,
        [TASK_KEYS.checkDigest]: expect.stringMatching(digestPattern),
      },
    ]);
    expect(failed.result?.check).toMatchObject({ digest: events[2].check_digest });
    expect(passed.result?.check).toMatchObject({ digest: events[3].check_digest });
    for (const secret of ["private-", daemon.home.dir, token, "program", "artifact", "diff"]) {
      expect(run.stdout).not.toContain(secret);
    }
  },
  LONG_TEST_TIMEOUT_MS,
);

test(
  "a worker, a mismatched commit and an archived task cannot publish a failed check",
  async () => {
    const daemon = await cleanups.startDaemon();
    const token = await assigned(daemon);
    const { id } = await enable(daemon, SEAT);
    const commitLength = 40;
    const digestLength = 64;
    const args = {
      action: "check-failed",
      id: privateId,
      attempt: 1,
      exitCode: 1,
      commit: "a".repeat(commitLength),
      digest: "b".repeat(digestLength),
    };
    const { host } = daemon;
    const target = [privateId, "1"];
    expect((await host.call("fleet", { args, read: readFleetReply })).ok).toBe(false);
    expect((await fleet(daemon, "report", ...target, args.commit)).ok).toBe(true);
    const worker = await daemon.connect(token);
    cleanups.add(() => worker.close());
    expect(await worker.call("fleet", { args, read: readFleetReply })).toMatchObject({
      ok: false,
      error: { error: "PRINCIPAL_DENIED" },
    });
    const mismatch = { ...args, commit: "b".repeat(commitLength) };
    expect((await host.call("fleet", { args: mismatch, read: readFleetReply })).ok).toBe(false);
    expect((await fleet(daemon, "verify", ...target, "manual")).ok).toBe(true);
    expect((await fleet(daemon, "archive", ...target)).ok).toBe(true);
    expect((await host.call("fleet", { args, read: readFleetReply })).ok).toBe(false);
    expect((await cli(daemon, SEAT, "events", id)).result).toMatchObject({
      events: [{ kind: "seat_live" }, { kind: "completion" }, { kind: "verifier", result: "pass" }],
    });
  },
  LONG_TEST_TIMEOUT_MS,
);

test(
  "only transitions reach the owner; retry reopens completion and manual verdicts carry no check",
  async () => {
    const daemon = await cleanups.startDaemon();
    await assigned(daemon);
    const { id } = await enable(daemon, SEAT);
    for (const [action, attempt, label] of [
      ["block", "1", "private-block"],
      ["block", "1", "private-block"],
      ["report", "1", "private-artifact"],
      ["report", "1", "private-artifact"],
      ["fail", "1", "private-reason"],
      ["retry", "1", SEAT],
      ["report", "2", "private-revision"],
      ["verify", "2", "private-attestation"],
    ] as const) {
      expect((await fleet(daemon, action, privateId, attempt, label)).ok).toBe(true);
    }
    const window = (await cli(daemon, SEAT, "events", id)).result;
    expect(window).toMatchObject({
      events: [
        { kind: "seat_live" },
        { kind: "intervention" },
        { kind: "completion" },
        { kind: "verifier", result: "fail" },
        { kind: "retry", attempt: 2 },
        { kind: "completion" },
        { kind: "verifier", result: "pass" },
      ],
    });
    expect(JSON.stringify(window)).not.toContain("private");
    expect(JSON.stringify(window)).not.toContain("check_");
  },
  LONG_TEST_TIMEOUT_MS,
);

test("a pipe meter crosses a budget once, even when work, dispatch and retry hit the same cap", async () => {
  const { daemon, task, sample } = await meterScene(cleanups);
  const { id } = await enable(daemon, seat);
  const target = { id: privateId, attempt: 1 };
  await task({ ...claim, id: privateId, budgetTokens: 5 });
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
  expect((await fleet(daemon, "retry", privateId, "1", seat)).ok).toBe(false);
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

test(
  "without consent fleet still reports, checks and verifies, with no signals to recover",
  async () => {
    const daemon = await cleanups.startDaemon();
    const { repo, commit, pass, fail } = await repository(daemon.home.dir);
    await assigned(daemon);
    const target = [privateId, "1"];
    expect((await fleet(daemon, "report", ...target, commit)).ok).toBe(true);
    const review = ["review", ...target, "--repo", repo, "--check"];
    expect((await fleet(daemon, ...review, fail)).ok).toBe(false);
    expect(await fleet(daemon, ...review, pass)).toMatchObject({ result: { task: { state: "verified" } } });
    const { id, event } = await enable(daemon, SEAT);
    expect((await cli(daemon, SEAT, "events", id)).result).toEqual({ events: [event] });
    expect((await cli(daemon, SEAT, "disable")).ok).toBe(true);
    expect((await fleet(daemon, "archive", ...target)).ok).toBe(true);
    expect((await cli(daemon, SEAT, "events", id)).ok).toBe(false);
  },
  LONG_TEST_TIMEOUT_MS,
);
