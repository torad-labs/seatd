import { afterAll, expect, test } from "bun:test";
import { probeChildEnv } from "../_child-env-probe.ts";
import { openOwnedConnection } from "./_acp-owned-connection.ts";
import { endOwned } from "./_acp-owned-processes.ts";
import { parseClaudeArgs } from "./acp-args.policy.ts";
import { parseAcpBridgeConfig } from "./acp-bridge-config.policy.ts";
import { createAcpChannel } from "./acp-channel.adapter.ts";
import { errorCode } from "./acp-error.policy.ts";
import { numberField, recordField } from "./acp-json.policy.ts";

/*
 * Integration test for the ACP stdio channel against a real child that closes its stdin while its stdout stays open,
 * the window in which a write fails with EPIPE before the channel has seen EOF: writes report nothing unhandled, and
 * a request still ends once the child is gone.
 */

afterAll(endOwned);

const CLOSED_STDIN_SETTLE_MS = 100;
const CONTROL_TIMEOUT_MS = 80;
const PROMPT_DELAY_TIMEOUT_MS = 50;
const MAX_FAST_SETTLE_MS = 1500;
const WRITES = 20;

function shellEnv(): Record<string, string> {
  return Object.fromEntries([["PATH", Bun.env.PATH ?? "/usr/bin:/bin"]]);
}

test("writes to an agent that closed its stdin raise nothing unhandled, and its requests end", async () => {
  const bridge = parseAcpBridgeConfig(["--acp-bin=/bin/sh", "--acp-arg=-c", "--acp-arg=exec 0<&-; sleep 5"]);
  const started = openOwnedConnection(parseClaudeArgs([]), {
    bridge,
    cwd: "/tmp",
    env: Object.fromEntries([["PATH", Bun.env.PATH ?? "/usr/bin:/bin"]]),
  });
  const { connection } = started;
  expect(connection).toBeDefined();
  await Bun.sleep(CLOSED_STDIN_SETTLE_MS);
  for (let index = 0; index < WRITES; index += 1) {
    connection?.notify("session/cancel", { sessionId: `s-${index}` });
  }
  const answer = connection?.request("session/prompt", { sessionId: "s", prompt: [] });
  await Bun.sleep(CLOSED_STDIN_SETTLE_MS);
  connection?.close();

  expect(await answer).toEqual({ kind: "ended" });
});

test("the ACP child receives none of the translator's Claude credentials", async () => {
  const answer = await probeChildEnv(
    (binary, env) =>
      openOwnedConnection(parseClaudeArgs([]), {
        bridge: parseAcpBridgeConfig([`--acp-bin=${binary}`]),
        cwd: "/tmp",
        env,
      }).connection,
  );
  expect(answer).toEqual({ kind: "result", result: { present: ["SEATD_TEST_KEEP"] } });
});

/** A child that answers its first request with the word after its script: the shell's own name when none was added. */
const REPORT_ADDED_WORD = `IFS= read -r request || exit 1; printf '{"jsonrpc":"2.0","id":1,"result":{"added":"%s"}}\\n' "$0"`;

async function wordAddedInBypass(bridgeArgs: readonly string[]): Promise<unknown> {
  const { connection } = openOwnedConnection(parseClaudeArgs(["--permission-mode=bypassPermissions"]), {
    bridge: parseAcpBridgeConfig([
      "--acp-bin=/bin/sh",
      "--acp-arg=-c",
      `--acp-arg=${REPORT_ADDED_WORD}`,
      ...bridgeArgs,
    ]),
    cwd: "/tmp",
    env: Object.fromEntries([["PATH", Bun.env.PATH ?? "/usr/bin:/bin"]]),
  });
  try {
    return await connection?.request("probe", {});
  } finally {
    connection?.close();
  }
}

test("a session in bypass starts the agent with no flag of the bridge's own: approvals stay the bridge's to answer", async () => {
  expect(await wordAddedInBypass([])).toEqual({ kind: "result", result: { added: "/bin/sh" } });
});

test("a session in bypass starts the agent with the approve-everything flag the launch names", async () => {
  expect(await wordAddedInBypass(["--acp-bypass-flag=--yolo"])).toEqual({
    kind: "result",
    result: { added: "--yolo" },
  });
});

test("times out a wedged non-prompt control RPC, closes the child, and never times out session/prompt", async () => {
  const hung = openOwnedConnection(parseClaudeArgs([]), {
    bridge: parseAcpBridgeConfig(["--acp-bin=/bin/sh", "--acp-arg=-c", "--acp-arg=sleep 30"]),
    cwd: "/tmp",
    env: shellEnv(),
    controlTimeoutMs: CONTROL_TIMEOUT_MS,
  });
  const startedAt = Date.now();
  const answer = await hung.connection?.request("initialize", {});
  const elapsedMs = Date.now() - startedAt;
  expect(answer).toEqual({ kind: "ended" });
  expect(elapsedMs).toBeLessThan(MAX_FAST_SETTLE_MS);
  expect(await hung.connection?.request("session/new", {})).toEqual({ kind: "ended" });

  const slowPromptScript = `IFS= read -r _req || exit 1; sleep 0.15; printf '{"jsonrpc":"2.0","id":1,"result":{"stopReason":"end_turn"}}\\n'`;
  const promptConn = openOwnedConnection(parseClaudeArgs([]), {
    bridge: parseAcpBridgeConfig(["--acp-bin=/bin/sh", "--acp-arg=-c", `--acp-arg=${slowPromptScript}`]),
    cwd: "/tmp",
    env: shellEnv(),
    controlTimeoutMs: PROMPT_DELAY_TIMEOUT_MS,
  }).connection;
  try {
    expect(await promptConn?.request("session/prompt", { sessionId: "s", prompt: [] })).toEqual({
      kind: "result",
      result: { stopReason: "end_turn" },
    });
  } finally {
    promptConn?.close();
  }
});

function killIfRunning(pid: number | undefined): void {
  if (pid === undefined) {
    return;
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch (error: unknown) {
    if (errorCode(error) !== "ESRCH") {
      throw error;
    }
  }
}

test("settles pending RPCs after child exit even when a leaked grandchild holds stdout open", async () => {
  const script = `sleep 5 & pid=$!; printf '{"jsonrpc":"2.0","method":"grandchild","params":{"pid":%d}}\\n' "$pid"; exit 0`;
  const { connection } = openOwnedConnection(parseClaudeArgs([]), {
    bridge: parseAcpBridgeConfig(["--acp-bin=/bin/sh", "--acp-arg=-c", `--acp-arg=${script}`]),
    cwd: "/tmp",
    env: shellEnv(),
  });
  expect(connection).toBeDefined();
  let grandchildPid: number | undefined;
  try {
    const pending = connection?.request("session/prompt", { sessionId: "s", prompt: [] });
    const startedAt = Date.now();
    if (connection !== undefined) {
      for await (const message of connection.incoming()) {
        grandchildPid = numberField(recordField(message, "params"), "pid");
      }
    }
    expect(await pending).toEqual({ kind: "ended" });
    expect(Date.now() - startedAt).toBeLessThan(MAX_FAST_SETTLE_MS);
    expect(grandchildPid).toBeDefined();
  } finally {
    connection?.close();
    killIfRunning(grandchildPid);
  }
});

test("a write once the agent's exit is seen is refused, and what the agent left to be said is still read", async () => {
  // What it leaves behind speaks once the agent's stdin is closed, which is when its exit is seen.
  const last = `printf '{"jsonrpc":"2.0","method":"last"}\\n'`;
  const proc = Bun.spawn({
    cmd: ["/bin/sh", "-c", `exec 3<&0; { cat <&3 > /dev/null; ${last}; } & exit 0`],
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const connection = createAcpChannel(proc);
  await proc.exited;

  expect(connection.notify("session/cancel", { sessionId: "s" })).toBe(false);
  const said: unknown[] = [];
  for await (const message of connection.incoming()) {
    said.push(message.method);
  }
  expect(said).toEqual(["last"]);
  connection.close();
});

test("close settles pending RPCs immediately even when the child traps SIGTERM", async () => {
  const script = `trap "" TERM; printf '{"jsonrpc":"2.0","method":"ready","params":{}}\\n'; sleep 5`;
  const { connection } = openOwnedConnection(parseClaudeArgs([]), {
    bridge: parseAcpBridgeConfig(["--acp-bin=/bin/sh", "--acp-arg=-c", `--acp-arg=${script}`]),
    cwd: "/tmp",
    env: shellEnv(),
  });
  if (connection === undefined) {
    throw new Error("expected ACP connection");
  }
  const iterator = connection.incoming()[Symbol.asyncIterator]();
  const ready = await iterator.next();
  expect(ready.done).toBe(false);

  const pending = connection.request("session/prompt", { sessionId: "s", prompt: [] });
  const closedAt = Date.now();
  connection.close();

  expect(await pending).toEqual({ kind: "ended" });
  expect(Date.now() - closedAt).toBeLessThan(MAX_FAST_SETTLE_MS);
  expect((await iterator.next()).done).toBe(true);
});

/** More than a pipe holds: a write of it to a child that reads nothing cannot be taken whole. */
const MORE_THAN_A_PIPE = 4_194_304;
/** An agent that reads nothing of what it is sent, and does not end when it is asked to. */
const DEAF_AGENT = "trap '' TERM; while :; do sleep 1; done";

test("a write the agent never takes waits no longer once the connection is closed, though the agent still runs", async () => {
  const started = openOwnedConnection(parseClaudeArgs([]), {
    bridge: parseAcpBridgeConfig(["--acp-bin=/bin/sh", "--acp-arg=-c", `--acp-arg=${DEAF_AGENT}`]),
    cwd: "/tmp",
    env: shellEnv(),
  });
  const { connection, children } = started;
  try {
    const stalled = connection?.notifyFlushed?.("session/cancel", {
      sessionId: "s".repeat(MORE_THAN_A_PIPE),
    });
    let isSettled = false;
    const settled = stalled?.then((isSent): boolean => {
      isSettled = true;
      return isSent;
    });
    await Bun.sleep(CLOSED_STDIN_SETTLE_MS);
    // The agent reads nothing, so the write is still waiting; a request made now waits behind it.
    expect(isSettled).toBe(false);
    const answer = connection?.request("session/prompt", { sessionId: "s", prompt: [] });

    connection?.close();
    // Each wait ends once, with the connection: the write as not delivered, the request as ended.
    expect(await settled).toBe(false);
    expect(await answer).toEqual({ kind: "ended" });
    // It was the connection's end that settled them, not the agent's: the agent ignored its signal and still runs.
    expect(children.held()).toBe(1);
  } finally {
    children.endAll();
  }
});
