import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { readFleetReply } from "@seatd/protocol/fleet";
import { TASK_KEYS } from "@seatd/protocol/task-signals";
import { realPathOf } from "#adapters/host-files/_real-path.ts";
import { LONG_TEST_TIMEOUT_MS, seatdAt } from "./_cli.ts";
import { type BootedDaemon, unwrap } from "./_harness.ts";
import { cleanups, cli, enable, fleet, SEAT } from "./_task-signals.ts";

afterEach(cleanups.runAll);

const digestPattern = /^[0-9a-f]{64}$/u;
const privateId = "private-ledger-task";
const commitLength = 40;
const digestLength = 64;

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
  failure = "exit 1",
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
  await Bun.write(fail, `#!/bin/sh\n${failure}\n`);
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
    const { id } = await enable(daemon, SEAT, "--extended");
    const target = [privateId, "1"];
    const reported = await fleet(daemon, "report", ...target, commit);
    expect(reported).toMatchObject({ ok: true, result: { task: { state: "reported" } } });
    const review = ["review", ...target, "--repo", repo, "--check"];
    const failed = await fleet(daemon, ...review, fail);
    expect(failed).toMatchObject({ ok: false, error: "REVIEW_FAILED", result: { check: { exitCode: 1 } } });
    expect(await fleet(daemon, ...review, fail)).toEqual(failed);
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

const moveHead = "git -c user.name=fixture -c user.email=test@example.invalid commit -qm moved --allow-empty";
test(
  "a failed check cannot label the original commit after either the files or HEAD change",
  async () => {
    for (const [change, script, isClean] of [
      ["dirty worktree", "touch leftover", false],
      ["moved HEAD", moveHead, true],
    ] as const) {
      const daemon = await cleanups.startDaemon();
      const { repo, commit, fail } = await repository(daemon.home.dir, `${script}\nexit 1`);
      await assigned(daemon);
      const { id } = await enable(daemon, SEAT, "--extended");
      const target = [privateId, "1"];
      expect((await fleet(daemon, "report", ...target, commit)).ok, change).toBe(true);
      const before = (await cli(daemon, SEAT, "events", id)).result;
      expect(before, change).toMatchObject({ events: [{ kind: "seat_live" }, { kind: "completion" }] });
      const failed = await fleet(daemon, "review", ...target, "--repo", repo, "--check", fail);
      const head = git(repo, "rev-parse", "HEAD");
      expect(head === commit, change).toBe(!isClean);
      expect(failed, change).toMatchObject({
        ok: false,
        error: "REVIEW_FAILED",
        reason: "the check exited 1",
        result: { head, isClean },
      });
      expect((await cli(daemon, SEAT, "events", id)).result, change).toEqual(before);
    }
  },
  LONG_TEST_TIMEOUT_MS,
);

test("failed checks distinguish attempt, commit, digest and exit code but not hex case", async () => {
  const daemon = await cleanups.startDaemon();
  await assigned(daemon);
  const { id } = await enable(daemon, SEAT, "--extended");
  const commit = "a".repeat(commitLength);
  const digest = "b".repeat(digestLength);
  const otherCommit = `${commit.slice(1)}c`;
  const otherDigest = "d".repeat(digestLength);
  const report = "aaaaaaaa";
  const failure = { action: "check-failed", id: privateId, attempt: 1, exitCode: 1, commit, digest };
  expect((await fleet(daemon, "report", privateId, "1", report)).ok).toBe(true);
  for (const args of [
    { ...failure, commit: commit.toUpperCase(), digest: digest.toUpperCase() },
    failure,
    { ...failure, commit: otherCommit },
    { ...failure, digest: otherDigest },
    { ...failure, exitCode: 2 },
    failure,
  ]) {
    expect((await daemon.host.call("fleet", { args, read: readFleetReply })).ok).toBe(true);
  }
  expect((await fleet(daemon, "fail", privateId, "1", "rejected")).ok).toBe(true);
  expect((await fleet(daemon, "retry", privateId, "1", SEAT)).ok).toBe(true);
  expect((await fleet(daemon, "report", privateId, "2", report)).ok).toBe(true);
  const args = { ...failure, attempt: 2 };
  expect((await daemon.host.call("fleet", { args, read: readFleetReply })).ok).toBe(true);
  const verdict = {
    kind: "verifier",
    result: "fail",
    [TASK_KEYS.checkExitCode]: 1,
    [TASK_KEYS.checkCommit]: commit,
    [TASK_KEYS.checkDigest]: digest,
  };
  expect((await cli(daemon, SEAT, "events", id)).result).toMatchObject({
    events: [
      { kind: "seat_live" },
      { kind: "completion" },
      verdict,
      { ...verdict, [TASK_KEYS.checkCommit]: otherCommit },
      { ...verdict, [TASK_KEYS.checkDigest]: otherDigest },
      { ...verdict, [TASK_KEYS.checkExitCode]: 2 },
      { kind: "verifier", result: "fail" },
      { kind: "retry", attempt: 2 },
      { kind: "completion" },
      verdict,
    ],
  });
  expect((await cli(daemon, SEAT, "disable")).ok).toBe(true);
  const next = await enable(daemon, SEAT, "--extended");
  expect((await daemon.host.call("fleet", { args, read: readFleetReply })).ok).toBe(true);
  expect((await cli(daemon, SEAT, "events", next.id)).result).toMatchObject({
    events: [next.event, verdict],
  });
});

test(
  "a worker, a mismatched commit and an archived task cannot publish a failed check",
  async () => {
    const daemon = await cleanups.startDaemon();
    const token = await assigned(daemon);
    const { id } = await enable(daemon, SEAT);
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
  "default v1 bridges manual and checked verdicts without metadata and silently reopens on retry",
  async () => {
    const daemon = await cleanups.startDaemon();
    const { repo, commit, pass, fail } = await repository(daemon.home.dir);
    await assigned(daemon);
    const { id } = await enable(daemon, SEAT);
    for (const [action, attempt, label] of [
      ["block", "1", "private-block"],
      ["block", "1", "private-block"],
      ["report", "1", "private-artifact"],
      ["report", "1", "private-artifact"],
      ["fail", "1", "private-reason"],
      ["retry", "1", SEAT],
      ["report", "2", commit],
      ["verify", "2", "private-attestation"],
    ] as const) {
      expect((await fleet(daemon, action, privateId, attempt, label)).ok).toBe(true);
    }
    const review = ["review", privateId, "2", "--repo", repo, "--check"];
    expect((await fleet(daemon, ...review, fail)).error).toBe("REVIEW_FAILED");
    expect((await fleet(daemon, ...review, fail)).error).toBe("REVIEW_FAILED");
    expect((await fleet(daemon, ...review, pass)).ok).toBe(true);
    const window = (await cli(daemon, SEAT, "events", id)).result;
    expect(window).toMatchObject({
      events: [
        { kind: "seat_live" },
        { kind: "intervention" },
        { kind: "completion" },
        { kind: "verifier", result: "fail" },
        { kind: "completion" },
        { kind: "verifier", result: "pass" },
        { kind: "verifier", result: "fail" },
        { kind: "verifier", result: "pass" },
      ],
    });
    expect(JSON.stringify(window)).not.toContain("private");
    expect(JSON.stringify(window)).not.toContain("check_");
  },
  LONG_TEST_TIMEOUT_MS,
);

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
