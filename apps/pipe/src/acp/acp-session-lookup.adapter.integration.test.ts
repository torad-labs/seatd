import { afterAll, expect, test } from "bun:test";
import type { Environment } from "@seatd/protocol/variable-names";
import { readProcStart } from "../composition/platform.ts";
import { endOwned, owning } from "./_acp-owned-processes.ts";
import { sessionRecordOfPid } from "./acp-session-lookup.adapter.ts";

afterAll(endOwned);

/*
 * `sessionRecordOfPid` reads `<config>/sessions/<pid>.json` only when the recorded process is still alive and matches
 * its recorded `procStart`, returning its existing working folder (`cwd`) alongside `sessionId` so a worktree entered
 * mid-session survives a model switch while a stale record left by a SIGKILLed process or reused PID is rejected.
 */

function makeConfigEnv(): {
  readonly configDir: string;
  readonly env: Environment;
  readonly sessionsDir: string;
} & AsyncDisposable {
  const configDir = `/tmp/seatd-session-lookup-${crypto.randomUUID()}`;
  const env: Environment = Object.fromEntries([["CLAUDE_CONFIG_DIR", configDir]]);
  return {
    configDir,
    env,
    sessionsDir: `${configDir}/sessions`,
    [Symbol.asyncDispose]: async (): Promise<void> => {
      await Bun.$`rm -rf ${configDir}`.quiet();
    },
  };
}

test("a live pid accepts a legacy record or matching start, carries an existing cwd, and rejects stale ownership", async () => {
  await using config = makeConfigEnv();
  const procStart = await readProcStart(process.pid);
  expect(procStart).toBeDefined();
  const worktreeDir = `${config.configDir}/worktree`;
  await Bun.$`mkdir -p ${worktreeDir}`.quiet();
  const record = `${config.sessionsDir}/${process.pid}.json`;
  await Bun.write(record, JSON.stringify({ pid: process.pid, sessionId: "live-without-start" }));
  expect(await sessionRecordOfPid(config.env, process.pid)).toEqual({
    sessionId: "live-without-start",
    cwd: undefined,
  });
  await Bun.write(
    record,
    JSON.stringify({ pid: process.pid, sessionId: "live-with-worktree", cwd: worktreeDir, procStart }),
  );
  expect(await sessionRecordOfPid(config.env, process.pid)).toEqual({
    sessionId: "live-with-worktree",
    cwd: worktreeDir,
  });
  await Bun.write(
    record,
    JSON.stringify({
      pid: process.pid,
      sessionId: "live-missing-cwd",
      cwd: `${config.configDir}/missing`,
      procStart,
    }),
  );
  expect(await sessionRecordOfPid(config.env, process.pid)).toEqual({
    sessionId: "live-missing-cwd",
    cwd: undefined,
  });
  await Bun.write(
    record,
    JSON.stringify({
      pid: process.pid,
      sessionId: "stale-reused-pid",
      procStart: `${procStart ?? ""}-old`,
    }),
  );
  expect(await sessionRecordOfPid(config.env, process.pid)).toBeUndefined();
});

test("returns undefined when the recorded process is no longer alive", async () => {
  await using config = makeConfigEnv();
  const child = owning(Bun.spawn(["true"], { stdout: "ignore", stderr: "ignore" }));
  await child.exited;

  await Bun.write(
    `${config.sessionsDir}/${child.pid}.json`,
    JSON.stringify({ pid: child.pid, sessionId: "dead-process-session" }),
  );
  expect(await sessionRecordOfPid(config.env, child.pid)).toBeUndefined();
});
