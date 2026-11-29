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

test("joins the exact session to its observed process and notices registration replacement", async () => {
  const rig = await registry();
  try {
    rig.write(rig.record);
    const target = await currentTarget({
      recordsDir: rig.root,
      sessionId: "wanted-session",
      owner: { pid: rig.pid },
      pidDomain: PID_DOMAIN,
      procStartForms: CLAUDE_START_FORMS,
    });
    expect(target.socketPath).toBe("/tmp/example-inbox.sock");
    rig.write({ ...rig.record, sessionId: "different-session" });
    expect(target.isCurrent()).toBe(false);
  } finally {
    await rig.dispose();
  }
});

test("a live native registration remains current when its process starts a helper process", async () => {
  const rig = await registry();
  try {
    rig.write(rig.record);
    const target = await currentTarget({
      recordsDir: rig.root,
      owner: { pid: rig.pid },
      pidDomain: PID_DOMAIN,
      procStartForms: CLAUDE_START_FORMS,
    });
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
  } finally {
    await rig.dispose();
  }
});

test.each([
  { procStart: "not-this-process" },
  { peerProtocol: 2 },
  { version: "" },
  { sessionId: "different-session" },
  { pidDomain: "foreign-namespace" },
])("does not select stale, incompatible or neighboring registrations: %j", async (change) => {
  const rig = await registry();
  try {
    rig.write({ ...rig.record, ...change });
    expect(
      findClaudePeer(
        {
          recordsDir: rig.root,
          sessionId: "wanted-session",
          owner: { pid: rig.pid },
          pidDomain: PID_DOMAIN,
          procStartForms: CLAUDE_START_FORMS,
        },
        hostObserver(),
      ),
    ).toBeUndefined();
  } finally {
    await rig.dispose();
  }
});

test("a seatd-pipe bridge's registration is never the socket's target, though it names its socket for other senders", async () => {
  const rig = await registry();
  try {
    const lookup = {
      recordsDir: rig.root,
      sessionId: "wanted-session",
      owner: { pid: rig.pid },
      pidDomain: PID_DOMAIN,
      procStartForms: CLAUDE_START_FORMS,
    };
    // The same registration without the bridge's mark is Claude Code's own, and is found.
    rig.write(rig.record);
    await currentTarget(lookup);
    rig.write({ ...rig.record, bridge: "seatd-pipe" });
    expect(findClaudePeer(lookup, hostObserver())).toBeUndefined();
  } finally {
    await rig.dispose();
  }
});

test("a socket a bridge's registration also names is still refused as claimed twice", async () => {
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
    rig.write({ ...rig.record, pid: 1, sessionId: "neighbor", bridge: "seatd-pipe" }, "1.json");
    expect(target.isCurrent()).toBe(false);
    expect(findClaudePeer(lookup, hostObserver())).toBeUndefined();
  } finally {
    await rig.dispose();
  }
});

test("a host that names no pid space matches no registration, its own included", async () => {
  const rig = await registry();
  try {
    rig.write(rig.record);
    const lookup = {
      recordsDir: rig.root,
      owner: { pid: rig.pid },
      pidDomain: undefined,
      procStartForms: CLAUDE_START_FORMS,
    };
    expect(findClaudePeer(lookup, hostObserver())).toBeUndefined();
  } finally {
    await rig.dispose();
  }
});

test("refuses a socket claimed by another registration", async () => {
  const rig = await registry();
  try {
    rig.write(rig.record);
    const target = await currentTarget({
      recordsDir: rig.root,
      owner: { pid: rig.pid },
      pidDomain: PID_DOMAIN,
      procStartForms: CLAUDE_START_FORMS,
    });
    rig.write({ ...rig.record, pid: 1, sessionId: "neighbor" }, "1.json");
    expect(target.isCurrent()).toBe(false);
    expect(
      findClaudePeer(
        {
          recordsDir: rig.root,
          sessionId: "wanted-session",
          owner: { pid: rig.pid },
          pidDomain: PID_DOMAIN,
          procStartForms: CLAUDE_START_FORMS,
        },
        hostObserver(),
      ),
    ).toBeUndefined();
  } finally {
    await rig.dispose();
  }
});
