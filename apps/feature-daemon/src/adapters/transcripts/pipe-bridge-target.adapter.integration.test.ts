import { expect, test } from "bun:test";
import { hostPidDomain } from "./_message-channel-files.ts";
import { claudeRecordedStartOf, hostFacts, processScopeFixture } from "./_process-scope-fixtures.ts";
import { withAsyncHome, writeFile } from "./_transcript-locator-fixtures.ts";
import { findPipeBridgePeer } from "./pipe-bridge-target.adapter.ts";
import type { SeatProcess } from "./transcript-locator.adapter.ts";

/*
 * The `<pid>.json` records a pipe seat's process is joined by when it has no peer socket: a real process in a scripted
 * scope, read through the host's own facts, and records written as Claude Code and `seatd-pipe` write them.
 */

const SESSION = "desktop-session";
/** How long before the process began an earlier process with its pid stamped its own start. */
const EARLIER_LIFE_MS = 600_000;
/** How long after the process began a stamp is too late to be its own. */
const TOO_LATE_MS = 120_000;

interface Held extends AsyncDisposable {
  readonly process: SeatProcess;
}
type Peer = ReturnType<typeof findPipeBridgePeer>;

/**
 * The process the records name: cat waiting on its input, which starts no thread and no child while it lives, so every
 * scan reads it whole. A scan reads a process's threads twice and is unknown if they moved (process-observation's
 * validate), and a Bun process goes on starting threads after it is ready and after a scan has read it still, so a
 * thread begun between the two reads left the lookup with no scan and the record joining nothing. The echoed line
 * shows cat runs. It ends when its input closes, so it ends with the test even when the test never disposes it.
 */
async function holdStill(): Promise<Held> {
  const startedAtMs = Date.now();
  const child = Bun.spawn(["/bin/cat"], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  child.stdin.write("ready\n");
  child.stdin.flush();
  const reader = child.stdout.getReader();
  const echoed = await reader.read();
  reader.releaseLock();
  if (echoed.done) {
    throw new Error("cat ended before it echoed its input");
  }
  return {
    process: { pid: child.pid, startedAtMs },
    [Symbol.asyncDispose]: async (): Promise<void> => {
      child.kill();
      await child.exited;
    },
  };
}

/** Writes `record` as the held process's, and looks for the bridge peer it names in the process's scope. */
function peerOf(home: string, held: Held, record: Readonly<Record<string, unknown>>): Peer {
  const { pid } = held.process;
  const scope = processScopeFixture([held.process]);
  writeFile(
    `${home}/sessions/${pid}.json`,
    JSON.stringify({ pid, sessionId: SESSION, cwd: home, ...record }),
  );
  return findPipeBridgePeer(
    {
      recordsDir: `${home}/sessions`,
      owner: { pid, scope: scope.scope },
      pidDomain: hostPidDomain(),
      procStartForms: ["start", "utc-ctime-seconds"],
    },
    scope.observer,
  );
}

/** Claude Code 2.1.330's socketless record of a session Claude Desktop runs: no start, only the one it stamped. */
function desktopRecord(stampedAt: number): Readonly<Record<string, unknown>> {
  return { startedAt: stampedAt, kind: "interactive", entrypoint: "claude-desktop", status: "idle" };
}

test("a socketless Desktop record that writes no start joins its process by the start it stamped", async () => {
  await withAsyncHome(async (home) => {
    await using held = await holdStill();
    const peer = peerOf(home, held, desktopRecord(Date.now()));
    expect(peer).toMatchObject({ pid: held.process.pid, sessionId: SESSION });
    // The start the target carries is the kernel's, never one a record wrote.
    const kernel = hostFacts().fact(held.process.pid);
    if (kernel.kind !== "known") {
      throw new Error(`the held process reads ${kernel.kind}`);
    }
    expect(peer?.procStart).toBe(kernel.value.start);
    expect(peer?.isCurrent()).toBe(true);
  });
});

test("a Desktop record stamped before its process began, or long after, joins nothing", async () => {
  await withAsyncHome(async (home) => {
    await using held = await holdStill();
    expect(peerOf(home, held, desktopRecord(held.process.startedAtMs - EARLIER_LIFE_MS))).toBeUndefined();
    expect(peerOf(home, held, desktopRecord(held.process.startedAtMs + TOO_LATE_MS))).toBeUndefined();
  });
});

test("an SDK-driven or bridge record that writes no start joins by its stamp; a terminal session's never does", async () => {
  await withAsyncHome(async (home) => {
    await using held = await holdStill();
    const stamped = { startedAt: Date.now(), kind: "interactive", status: "idle" };
    // Splice's Desktop bridge runs Claude Code over stream-json with no Desktop entrypoint set: the SDK's.
    expect(peerOf(home, held, { ...stamped, entrypoint: "sdk-cli" })).toMatchObject({
      pid: held.process.pid,
    });
    // The bridge's own record, when it could not read its start.
    expect(peerOf(home, held, { ...stamped, bridge: "seatd-pipe" })).toMatchObject({ pid: held.process.pid });
    // A terminal Claude Code session, which no program drives.
    expect(peerOf(home, held, { ...stamped, entrypoint: "cli" })).toBeUndefined();
  });
});

test("a record that names neither the bridge nor Desktop, or another pid space, joins nothing", async () => {
  await withAsyncHome(async (home) => {
    await using held = await holdStill();
    expect(peerOf(home, held, { startedAt: Date.now(), kind: "interactive" })).toBeUndefined();
    expect(
      peerOf(home, held, { ...desktopRecord(Date.now()), pidDomain: "linux:another:pid:[1]" }),
    ).toBeUndefined();
  });
});

test("a bridge record that names its peer socket for other senders still joins; another program's never does", async () => {
  await withAsyncHome(async (home) => {
    await using held = await holdStill();
    const socket = { messagingSocketPath: `${home}/cc-socks/${held.process.pid}.sock`, peerProtocol: 1 };
    const bridge = {
      bridge: "seatd-pipe",
      procStart: claudeRecordedStartOf(held.process.pid),
      pidDomain: hostPidDomain(),
    };
    const seated = peerOf(home, held, { ...bridge, ...socket });
    expect(seated).toMatchObject({ pid: held.process.pid, sessionId: SESSION });
    expect(seated?.isCurrent()).toBe(true);
    // Claude Code that serves its own socket is reached there, where it verifies the sender itself.
    expect(peerOf(home, held, { ...desktopRecord(Date.now()), ...socket })).toBeUndefined();
  });
});

test("a bridge record still joins by the start it records, in this pid space", async () => {
  await withAsyncHome(async (home) => {
    await using held = await holdStill();
    const procStart = claudeRecordedStartOf(held.process.pid);
    const bridge = { bridge: "seatd-pipe", procStart, pidDomain: hostPidDomain() };
    expect(peerOf(home, held, bridge)).toMatchObject({ pid: held.process.pid, sessionId: SESSION });
    expect(peerOf(home, held, { ...bridge, pidDomain: "linux:another:pid:[1]" })).toBeUndefined();
  });
});
