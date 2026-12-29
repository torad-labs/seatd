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

test("a live pid accepts a legacy record or a matching start but rejects stale ownership", async () => {
  await using config = makeConfigEnv();
  const procStart = await readProcStart(process.pid);
  expect(procStart).toBeDefined();
  const record = `${config.sessionsDir}/${process.pid}.json`;
  await Bun.write(record, JSON.stringify({ pid: process.pid, sessionId: "live-without-start" }));
  expect(await sessionIdOfPid(config.env, process.pid)).toBe("live-without-start");
  await Bun.write(record, JSON.stringify({ pid: process.pid, sessionId: "live-with-start", procStart }));
  expect(await sessionIdOfPid(config.env, process.pid)).toBe("live-with-start");
  await Bun.write(
    record,
    JSON.stringify({
      pid: process.pid,
      sessionId: "stale-reused-pid",
      procStart: `${procStart ?? ""}-old`,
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
