import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { claudeRecordedStartOf, hostObserver } from "./_process-scope-fixtures.ts";
import { findClaudePeer, type PeerLookup, type PeerTarget } from "./claude-peer-target.adapter.ts";

const OBSERVATION_BASELINE_MS = 1000;
/** The pid space the test's records and lookups name: the adapter compares it, and the host's facts give it. */
const PID_DOMAIN = "linux:test-machine:pid:[4026531836]";
/** The forms Claude Code's shipped profile says it records its start in, as message-channels.ts passes them on. */
const CLAUDE_START_FORMS: readonly ("start" | "utc-ctime-seconds")[] = ["start", "utc-ctime-seconds"];
async function currentTarget(lookup: PeerLookup): Promise<PeerTarget> {
  const observer = hostObserver();
  const deadline = Date.now() + OBSERVATION_BASELINE_MS;
  while (Date.now() < deadline) {
    const target = findClaudePeer(lookup, observer);
    if (target?.isCurrent() === true) {
      return target;
    }
    await Bun.sleep(1);
  }
  throw new Error("the peer registration never established a current, identity-checked target");
}

async function registry(): Promise<{
  readonly pid: number;
  readonly root: string;
  readonly record: Record<string, unknown>;
  write(record: Record<string, unknown>, name?: string): void;
  startHelper(): Promise<void>;
  dispose(): Promise<void>;
}> {
  const root = mkdtempSync("/tmp/seatd-peer-records-");
  const child = Bun.spawn(
    [process.execPath, Bun.fileURLToPath(new URL("./_claude-peer-process.ts", import.meta.url))],
    {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const reader = child.stdout.getReader();
  await reader.read();
  reader.releaseLock();
  const start = claudeRecordedStartOf(child.pid);
  const record = {
    pid: child.pid,
    pidDomain: PID_DOMAIN,
    procStart: start,
    sessionId: "wanted-session",
    messagingSocketPath: "/tmp/example-inbox.sock",
    peerProtocol: 1,
    version: "2.1.323",
  };
  return {
    pid: child.pid,
    root,
    record,
    write: (row: Record<string, unknown>, name = `${child.pid}.json`): void => {
      writeFileSync(join(root, name), JSON.stringify(row));
    },
    startHelper: async (): Promise<void> => {
      child.stdin.write("start worker\n");
      child.stdin.flush();
      const next = child.stdout.getReader();
      await next.read();
      next.releaseLock();
    },
    dispose: async (): Promise<void> => {
      child.kill();
      await child.exited;
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("a native target survives a new helper but not a session change in its own registration", async () => {
  const rig = await registry();
  try {
    rig.write(rig.record);
    const lookup = {
      recordsDir: rig.root,
      owner: { pid: rig.pid },
      pidDomain: PID_DOMAIN,
      procStartForms: CLAUDE_START_FORMS,
    };
    expect(findClaudePeer({ ...lookup, pidDomain: undefined }, hostObserver())).toBeUndefined();
    const target = await currentTarget(lookup);
    expect(target.socketPath).toBe("/tmp/example-inbox.sock");
    const wanted = { ...lookup, sessionId: "wanted-session" };
    const exact = await currentTarget(wanted);
    expect(exact.socketPath).toBe(target.socketPath);
    await rig.startHelper();
    const deadline = Date.now() + OBSERVATION_BASELINE_MS;
    // The answer the wait ends on is the one checked: asked again, a look taken while the helper is still starting
    // can see its tree change between two reads and answer unknown, as on a loaded check machine on November 19, 2026.
    let isCurrent = target.isCurrent();
    while (!isCurrent && Date.now() < deadline) {
      await Bun.sleep(1);
      isCurrent = target.isCurrent();
    }
    expect(isCurrent).toBe(true);
    rig.write({ ...rig.record, sessionId: "different-session" });
    expect(target.isCurrent()).toBe(false);
    expect(exact.isCurrent()).toBe(false);
    expect(findClaudePeer(wanted, hostObserver())).toBeUndefined();
    expect((await currentTarget(lookup)).sessionId).toBe("different-session");
  } finally {
    await rig.dispose();
  }
});

test("stale, incompatible, foreign or seatd-bridged registrations revoke a known live socket target", async () => {
  const rig = await registry();
  try {
    const lookup = {
      recordsDir: rig.root,
      sessionId: "wanted-session",
      owner: { pid: rig.pid },
      pidDomain: PID_DOMAIN,
      procStartForms: CLAUDE_START_FORMS,
    };
    for (const change of [
      { procStart: "not-this-process" },
      { peerProtocol: 2 },
      { version: "" },
      { pidDomain: "foreign-namespace" },
      { bridge: "seatd-pipe" },
    ]) {
      rig.write(rig.record);
      const original = await currentTarget(lookup);
      rig.write({ ...rig.record, ...change });
      expect(original.isCurrent(), JSON.stringify(change)).toBe(false);
      expect(findClaudePeer(lookup, hostObserver()), JSON.stringify(change)).toBeUndefined();
    }
  } finally {
    await rig.dispose();
  }
});

test("a socket claimed twice stays unavailable when the rival adopts the pipe route", async () => {
  const rig = await registry();
  try {
    rig.write(rig.record);
    const lookup = {
      recordsDir: rig.root,
      sessionId: "wanted-session",
      owner: { pid: rig.pid },
      pidDomain: PID_DOMAIN,
      procStartForms: CLAUDE_START_FORMS,
    };
    const target = await currentTarget(lookup);
    const rival = { ...rig.record, pid: 1, sessionId: "neighbor" };
    rig.write(rival, "1.json");
    expect(target.isCurrent()).toBe(false);
    expect(findClaudePeer(lookup, hostObserver())).toBeUndefined();
    rig.write({ ...rival, bridge: "seatd-pipe" }, "1.json");
    expect(target.isCurrent()).toBe(false);
    expect(findClaudePeer(lookup, hostObserver())).toBeUndefined();
  } finally {
    await rig.dispose();
  }
});
