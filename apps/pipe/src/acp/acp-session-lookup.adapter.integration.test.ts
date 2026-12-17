import { afterAll, expect, test } from "bun:test";
import type { Environment } from "@seatd/protocol/variable-names";
import { readProcStart } from "../composition/platform.ts";
import { endOwned, owning } from "./_acp-owned-processes.ts";
import { sessionIdOfPid } from "./acp-session-lookup.adapter.ts";

afterAll(endOwned);

/*
 * `sessionIdOfPid` reads `<config>/sessions/<pid>.json` only when the recorded process is still alive and matches
 * its recorded `procStart`, so a stale record left by a SIGKILLed process or a reused PID never resumes another
 * session's conversation.
 */

function makeConfigEnv(): { readonly env: Environment; readonly sessionsDir: string } & AsyncDisposable {
  const configDir = `/tmp/seatd-session-lookup-${crypto.randomUUID()}`;
  const env: Environment = Object.fromEntries([["CLAUDE_CONFIG_DIR", configDir]]);
  return {
    env,
    sessionsDir: `${configDir}/sessions`,
    [Symbol.asyncDispose]: async (): Promise<void> => {
      await Bun.$`rm -rf ${configDir}`.quiet();
    },
  };
}

test("returns sessionId for a live process whose procStart matches", async () => {
  await using config = makeConfigEnv();
  const procStart = await readProcStart(process.pid);
  expect(procStart).toBeDefined();

  await Bun.write(
    `${config.sessionsDir}/${process.pid}.json`,
    JSON.stringify({ pid: process.pid, sessionId: "live-with-start", procStart }),
  );
  expect(await sessionIdOfPid(config.env, process.pid)).toBe("live-with-start");
});

test("returns sessionId for a live process when procStart is absent", async () => {
  await using config = makeConfigEnv();

  await Bun.write(
    `${config.sessionsDir}/${process.pid}.json`,
    JSON.stringify({ pid: process.pid, sessionId: "live-without-start" }),
  );
  expect(await sessionIdOfPid(config.env, process.pid)).toBe("live-without-start");
});

test("returns undefined when a live process's procStart disagrees with the record (reused PID)", async () => {
  await using config = makeConfigEnv();
  const actualStart = await readProcStart(process.pid);
  expect(actualStart).toBeDefined();

  await Bun.write(
    `${config.sessionsDir}/${process.pid}.json`,
    JSON.stringify({
      pid: process.pid,
      sessionId: "stale-reused-pid",
      procStart: `${actualStart ?? ""}-old`,
    }),
  );
  expect(await sessionIdOfPid(config.env, process.pid)).toBeUndefined();
});

test("returns undefined when the recorded process is no longer alive", async () => {
  await using config = makeConfigEnv();
  const child = owning(Bun.spawn(["true"], { stdout: "ignore", stderr: "ignore" }));
  await child.exited;

  await Bun.write(
    `${config.sessionsDir}/${child.pid}.json`,
    JSON.stringify({ pid: child.pid, sessionId: "dead-process-session" }),
  );
  expect(await sessionIdOfPid(config.env, child.pid)).toBeUndefined();
});
