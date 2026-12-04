import { afterEach, expect, test } from "bun:test";
import type { Environment } from "@seatd/protocol/variable-names";
import { readProcStart } from "../composition/platform.ts";
import { sessionIdOfPid } from "./acp-session-lookup.adapter.ts";

/*
 * `sessionIdOfPid` reads `<config>/sessions/<pid>.json` only when the recorded process is still alive and matches
 * its recorded `procStart`, so a stale record left by a SIGKILLed process or a reused PID never resumes another
 * session's conversation.
 */

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await Bun.$`rm -rf ${dir}`.quiet();
  }
});

function makeConfigEnv(): { readonly env: Environment; readonly sessionsDir: string } {
  const configDir = `/tmp/seatd-session-lookup-${crypto.randomUUID()}`;
  tempDirs.push(configDir);
  const env: Environment = Object.fromEntries([["CLAUDE_CONFIG_DIR", configDir]]);
  return { env, sessionsDir: `${configDir}/sessions` };
}

test("returns sessionId for a live process whose procStart matches", async () => {
  const { env, sessionsDir } = makeConfigEnv();
  const procStart = await readProcStart(process.pid);
  expect(procStart).toBeDefined();

  await Bun.write(
    `${sessionsDir}/${process.pid}.json`,
    JSON.stringify({ pid: process.pid, sessionId: "live-with-start", procStart }),
  );
  expect(await sessionIdOfPid(env, process.pid)).toBe("live-with-start");
});

test("returns sessionId for a live process when procStart is absent", async () => {
  const { env, sessionsDir } = makeConfigEnv();

  await Bun.write(
    `${sessionsDir}/${process.pid}.json`,
    JSON.stringify({ pid: process.pid, sessionId: "live-without-start" }),
  );
  expect(await sessionIdOfPid(env, process.pid)).toBe("live-without-start");
});

test("returns undefined when a live process's procStart disagrees with the record (reused PID)", async () => {
  const { env, sessionsDir } = makeConfigEnv();
  const actualStart = await readProcStart(process.pid);
  expect(actualStart).toBeDefined();

  await Bun.write(
    `${sessionsDir}/${process.pid}.json`,
    JSON.stringify({
      pid: process.pid,
      sessionId: "stale-reused-pid",
      procStart: `${actualStart ?? ""}-old`,
    }),
  );
  expect(await sessionIdOfPid(env, process.pid)).toBeUndefined();
});

test("returns undefined when the recorded process is no longer alive", async () => {
  const { env, sessionsDir } = makeConfigEnv();
  const child = Bun.spawn(["true"], { stdout: "ignore", stderr: "ignore" });
  await child.exited;

  await Bun.write(
    `${sessionsDir}/${child.pid}.json`,
    JSON.stringify({ pid: child.pid, sessionId: "dead-process-session" }),
  );
  expect(await sessionIdOfPid(env, child.pid)).toBeUndefined();
});
