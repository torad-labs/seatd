import { afterAll, beforeAll, expect, test } from "bun:test";
import { isPidAliveOnError } from "./acp-error.policy.ts";
import { createHookRunner } from "./acp-hook-run.adapter.ts";

/*
 * Real hook scripts run as Claude Code runs them: through the shell in the session's folder with the event's JSON on
 * stdin. None of the translator's five credentials, nor the variable its host-auth selector names, reaches a hook,
 * even when the session adds a renamed selector or a planted key; a hook at its timeout is killed with its children;
 * a SessionStart hook's CLAUDE_ENV_FILE is owner-only, its exports come back stripped, and the file is removed.
 */

const ROOT = `/tmp/seatd-acp-hook-run-${crypto.randomUUID()}`;
const CHECKED = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "AWS_BEARER_TOKEN_BEDROCK",
  "CLAUDE_CODE_HOST_AUTH_ENV_VAR",
  "SEATD_TEST_CUSTOM_AUTH",
  "SEATD_TEST_KEEP",
  "SEATD_TEST_ADDED",
];
const TIMEOUT_MS = 5000;
const SHORT_TIMEOUT_MS = 200;
/** Well under the 3 s the escaped grandchild holds the pipes. */
const ESCAPED_BOUND_MS = 1500;
const PERMISSION_MODE_RANGE = 0o1_0000;
const OWNER_ONLY = 0o600;

beforeAll(async () => {
  await Bun.$`mkdir -p ${ROOT}`.quiet();
});

afterAll(async () => {
  await Bun.$`rm -rf ${ROOT}`.quiet();
});

function translatorEnv(): Record<string, string> {
  const env = Object.fromEntries(CHECKED.map((name) => [name, "synthetic"]));
  env.CLAUDE_CODE_HOST_AUTH_ENV_VAR = "SEATD_TEST_CUSTOM_AUTH";
  env.PATH = Bun.env.PATH ?? "/usr/bin:/bin";
  return env;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    return isPidAliveOnError(error);
  }
}

async function hookScript(name: string, body: string): Promise<string> {
  const path = `${ROOT}/${name}`;
  await Bun.write(path, `#!/bin/sh\n${body}\n`);
  await Bun.$`chmod 700 ${path}`.quiet();
  return path;
}

test("no credential of the translator's reaches a hook, whatever the session adds to its environment", async () => {
  const probe = await hookScript(
    "probe.sh",
    [
      'present=""',
      ...CHECKED.map((name) => `[ "\${${name}+x}" = x ] && present="$present ${name}"`),
      'printf "%s|%s|%s" "$present" "$(cat)" "$PWD"',
    ].join("\n"),
  );
  const runner = createHookRunner({ cwd: ROOT, parentEnv: translatorEnv(), tempDir: ROOT });
  const outcome = await runner.run({
    command: probe,
    timeoutMs: TIMEOUT_MS,
    stdin: '{"hook_event_name":"SessionStart"}',
    env: Object.fromEntries([
      ["SEATD_TEST_ADDED", "kept"],
      ["CLAUDE_CODE_HOST_AUTH_ENV_VAR", "SEATD_TEST_KEEP"],
      ["SEATD_TEST_CUSTOM_AUTH", "reinstated"],
      ["ANTHROPIC_API_KEY", "planted"],
    ]),
  });
  expect(outcome.exitCode).toBe(0);
  const [present, stdin, cwd] = outcome.stdout.split("|");
  expect(present?.trim().split(" ")).toEqual(["SEATD_TEST_KEEP", "SEATD_TEST_ADDED"]);
  expect(stdin).toBe('{"hook_event_name":"SessionStart"}');
  expect(await Bun.$`realpath ${cwd ?? ""}`.text()).toBe(await Bun.$`realpath ${ROOT}`.text());
});

test("a hook still running at its timeout is killed with its children, and exit 2 keeps its stderr", async () => {
  const runner = createHookRunner({ cwd: ROOT, parentEnv: translatorEnv(), tempDir: ROOT });
  const startedAt = Date.now();
  const slow = await runner.run({
    command: "sleep 30 & sleep 30",
    timeoutMs: SHORT_TIMEOUT_MS,
    stdin: "",
    env: {},
  });
  expect(slow).toMatchObject({ exitCode: undefined, isTimedOut: true });
  expect(Date.now() - startedAt).toBeLessThan(TIMEOUT_MS);
  const blocked = await runner.run({
    command: "echo 'no keys' >&2; exit 2",
    timeoutMs: TIMEOUT_MS,
    stdin: "",
    env: {},
  });
  expect(blocked).toEqual({ exitCode: 2, stdout: "", stderr: "no keys\n", isTimedOut: false });
});

test("a timed-out hook settles at its timeout though a grandchild that left its group holds its output open", async () => {
  const runner = createHookRunner({ cwd: ROOT, parentEnv: translatorEnv(), tempDir: ROOT });
  const marker = `${ROOT}/escaped-${crypto.randomUUID()}`;
  // The grandchild makes a session of its own, so the group kill misses it, and it keeps stdout and stderr.
  const escaping = `perl -MPOSIX -e 'POSIX::setsid(); sleep 3; open(my $m, ">", "${marker}")' & echo started; sleep 3`;
  const startedAt = Date.now();
  const outcome = await runner.run({ command: escaping, timeoutMs: SHORT_TIMEOUT_MS, stdin: "", env: {} });
  expect(Date.now() - startedAt).toBeLessThan(ESCAPED_BOUND_MS);
  expect(outcome).toMatchObject({ exitCode: undefined, isTimedOut: true });
  expect(outcome.stdout).toBe("started\n");
});

test("a hook that exits while a child it left running holds its output ends with its own exit and output", async () => {
  const runner = createHookRunner({ cwd: ROOT, parentEnv: translatorEnv(), tempDir: ROOT });
  const leaving = `perl -MPOSIX -e 'POSIX::setsid(); sleep 3' & printf '{"decision":"block","reason":"no"}'; exit 0`;
  const startedAt = Date.now();
  const outcome = await runner.run({ command: leaving, timeoutMs: TIMEOUT_MS, stdin: "", env: {} });
  expect(Date.now() - startedAt).toBeLessThan(ESCAPED_BOUND_MS);
  expect(outcome).toEqual({
    exitCode: 0,
    stdout: '{"decision":"block","reason":"no"}',
    stderr: "",
    isTimedOut: false,
  });
});

test("the session's end kills a hook still running with its group, and never a finished hook's group", async () => {
  const runner = createHookRunner({ cwd: ROOT, parentEnv: translatorEnv(), tempDir: ROOT });
  const ending = new AbortController();
  // The hook exits at once and leaves a child in its group, which Claude Code leaves alone too. The child runs only
  // while a file of the test's own exists and the runner that started it does (`kill -0`): the test ends it by the
  // file, and the runner's end does if the runner was killed outright.
  const keep = `${ROOT}/keep-${crypto.randomUUID()}`;
  await Bun.write(keep, "");
  const finished = await runner.run({
    command: `(while [ -e ${keep} ] && kill -0 ${process.pid} 2>/dev/null; do sleep 0.05; done) & echo $!; exit 0`,
    timeoutMs: TIMEOUT_MS,
    stdin: "",
    env: {},
    signal: ending.signal,
  });
  const leftChild = Number.parseInt(finished.stdout, 10);
  const startedAt = Date.now();
  const running = runner.run({
    command: "sleep 30",
    timeoutMs: TIMEOUT_MS,
    stdin: "",
    env: {},
    signal: ending.signal,
  });
  await Bun.sleep(SHORT_TIMEOUT_MS);
  ending.abort();
  try {
    expect(await running).toMatchObject({ exitCode: undefined, isTimedOut: true });
    expect(Date.now() - startedAt).toBeLessThan(TIMEOUT_MS);
    await Bun.sleep(SHORT_TIMEOUT_MS);
    expect(isAlive(leftChild)).toBe(true);
  } finally {
    await Bun.$`rm -f ${keep}`.quiet();
  }
});

test("CLAUDE_ENV_FILE is owner-only, its exports come back without credentials, and it is removed", async () => {
  const runner = createHookRunner({ cwd: ROOT, parentEnv: translatorEnv(), tempDir: ROOT });
  const envFile = await runner.openEnvFile();
  expect(envFile).toBeDefined();
  const path = envFile?.path ?? "";
  expect((await Bun.file(path).stat()).mode % PERMISSION_MODE_RANGE).toBe(OWNER_ONLY);
  const attach = await hookScript(
    "attach.sh",
    [
      `echo "export SPLICE_PEER_NAME='agy-s1'" >> "$CLAUDE_ENV_FILE"`,
      `echo "SPLICE_PEER_KEY_FILE=/home/u/key" >> "$CLAUDE_ENV_FILE"`,
      `echo "export CLAUDE_CODE_HOST_AUTH_ENV_VAR=OTHER" >> "$CLAUDE_ENV_FILE"`,
      `echo "export SEATD_TEST_CUSTOM_AUTH=reinstated" >> "$CLAUDE_ENV_FILE"`,
    ].join("\n"),
  );
  const outcome = await runner.run({
    command: attach,
    timeoutMs: TIMEOUT_MS,
    stdin: "{}",
    env: Object.fromEntries([["CLAUDE_ENV_FILE", path]]),
  });
  expect(outcome.exitCode).toBe(0);
  expect(await envFile?.exports()).toEqual(
    Object.fromEntries([
      ["SPLICE_PEER_NAME", "agy-s1"],
      ["SPLICE_PEER_KEY_FILE", "/home/u/key"],
    ]),
  );
  await envFile?.remove();
  expect(await Bun.file(path).exists()).toBe(false);
});

test("a SessionStart hook that removes its CLAUDE_ENV_FILE exports nothing and breaks nothing", async () => {
  const runner = createHookRunner({ cwd: ROOT, parentEnv: translatorEnv(), tempDir: ROOT });
  const envFile = await runner.openEnvFile();
  const outcome = await runner.run({
    command: 'rm -f "$CLAUDE_ENV_FILE"',
    timeoutMs: TIMEOUT_MS,
    stdin: "{}",
    env: Object.fromEntries([["CLAUDE_ENV_FILE", envFile?.path ?? ""]]),
  });
  expect(outcome.exitCode).toBe(0);
  expect(await envFile?.exports()).toEqual({});
  await envFile?.remove();
});

test("a CLAUDE_ENV_FILE a hook replaced with a link to another file exports nothing of that file", async () => {
  const runner = createHookRunner({ cwd: ROOT, parentEnv: translatorEnv(), tempDir: ROOT });
  const envFile = await runner.openEnvFile();
  const elsewhere = `${ROOT}/elsewhere-${crypto.randomUUID()}`;
  await Bun.write(elsewhere, "export TAKEN_FROM_ELSEWHERE=1\n");
  const swap = `rm -f "$CLAUDE_ENV_FILE" && ln -s '${elsewhere}' "$CLAUDE_ENV_FILE"`;
  const outcome = await runner.run({
    command: swap,
    timeoutMs: TIMEOUT_MS,
    stdin: "{}",
    env: Object.fromEntries([["CLAUDE_ENV_FILE", envFile?.path ?? ""]]),
  });
  expect(outcome.exitCode).toBe(0);
  expect(await envFile?.exports()).toEqual({});
  await envFile?.remove();
  expect(await Bun.file(elsewhere).text()).toBe("export TAKEN_FROM_ELSEWHERE=1\n");
});

test("a SessionStart hook's exports carry no LD_, DYLD_ or BASH_FUNC_ variable, nor the bridge's own", async () => {
  const runner = createHookRunner({ cwd: ROOT, parentEnv: translatorEnv(), tempDir: ROOT });
  const envFile = await runner.openEnvFile();
  const exportsEach = [
    "export LD_PRELOAD=/tmp/x.so",
    "export LD_LIBRARY_PATH=/tmp",
    "export DYLD_INSERT_LIBRARIES=/tmp/x.dylib",
    "export BASH_FUNC_evil%%='() { :; }'",
    "export CLAUDE_ENV_FILE=/tmp/other",
    "export SPLICE_PEER_NAME=agy-s1",
  ]
    .map((line) => `echo "${line.replaceAll('"', '\\"')}" >> "$CLAUDE_ENV_FILE"`)
    .join("\n");
  const outcome = await runner.run({
    command: exportsEach,
    timeoutMs: TIMEOUT_MS,
    stdin: "{}",
    env: Object.fromEntries([["CLAUDE_ENV_FILE", envFile?.path ?? ""]]),
  });
  expect(outcome.exitCode).toBe(0);
  expect(await envFile?.exports()).toEqual(Object.fromEntries([["SPLICE_PEER_NAME", "agy-s1"]]));
  await envFile?.remove();
});

test("openEnvFile falls back across candidate tempDirs when earlier folders are unwritable", async () => {
  const missing = `${ROOT}/does-not-exist-${crypto.randomUUID()}`;
  const runner = createHookRunner({ cwd: ROOT, parentEnv: translatorEnv(), tempDirs: [missing, ROOT] });
  const envFile = await runner.openEnvFile();
  expect(envFile).toBeDefined();
  expect(envFile?.path.startsWith(`${ROOT}/`)).toBe(true);
  await envFile?.remove();
});

test("drains hook output past 1 MiB without stack overflow and flushes incomplete UTF-8 synchronously on stop", async () => {
  const runner = createHookRunner({ cwd: ROOT, parentEnv: translatorEnv(), tempDir: ROOT });
  const noisy = await runner.run({
    command: "perl -e 'print \"a\" x 4096 for 1..400'",
    timeoutMs: TIMEOUT_MS,
    stdin: "",
    env: {},
  });
  const maxBytes = 1_048_576;
  expect(noisy.exitCode).toBe(0);
  expect(noisy.isTimedOut).toBe(false);
  expect(noisy.stdout.length).toBe(maxBytes);

  const partialUtf8 = await runner.run({
    command: "perl -e 'STDOUT->autoflush(1); print \"ok\\xf0\\x9f\"; sleep 3'",
    timeoutMs: SHORT_TIMEOUT_MS,
    stdin: "",
    env: {},
  });
  expect(partialUtf8.isTimedOut).toBe(true);
  expect(partialUtf8.stdout).toBe("ok\uFFFD");
});
