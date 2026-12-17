import { expect, test } from "bun:test";
import { probeChildEnv } from "../_child-env-probe.ts";
import { waitUntil } from "../acp/_acp-wait.ts";
import { parseClaudeArgs } from "../acp/acp-args.policy.ts";
import { bytesOfReadable, linesOfBytes } from "../acp/acp-files.adapter.ts";
import { pipeBindings } from "../composition/pipe-bindings.ts";
import { startCodexProcess } from "./codex-process.adapter.ts";

const PIPE = Bun.fileURLToPath(new URL("../main.ts", import.meta.url));
const CREDENTIALS = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "AWS_BEARER_TOKEN_BEDROCK",
  "CLAUDE_CODE_HOST_AUTH_ENV_VAR",
  "FIXTURE_HOST_KEY",
] as const;
const HOST_SELECTOR = "CLAUDE_CODE_HOST_AUTH_ENV_VAR";
const FIXTURE_PATH = "/usr/bin:/bin";
const SIGTERM_EXIT = 143;
const SIGINT_EXIT = 130;
const SIGHUP_EXIT = 129;
const SIGQUIT_EXIT = 131;

// This peer completes after a decline unless it is asked to ignore both interrupt and SIGTERM.
const CODEX = `const receive = console[Symbol.asyncIterator]();
const send = (message) => console.log(JSON.stringify(message));
const answer = (id, result) => send({jsonrpc:"2.0", id, result});
let trace = [];
const hold = Bun.env.FIXTURE_MODE === "hold";
const crashFirst = Bun.env.FIXTURE_MODE === "crash-first";
const traceFile = Bun.file(Bun.env.FIXTURE_TRACE_FILE);
if (crashFirst && await traceFile.exists()) trace = await traceFile.json();
const isFirstChild = trace.length === 0;
if (hold) process.on("SIGTERM", () => {});
const record = async (event) => {
  trace.push(event);
  await Bun.write(Bun.env.FIXTURE_TRACE_FILE, JSON.stringify(trace));
};
if (crashFirst) await record(process.pid);
await Bun.write(Bun.env.FIXTURE_ENV_FILE, JSON.stringify({keys:Object.keys(Bun.env), path:Bun.env.PATH, pid:process.pid}));
for (;;) {
  const next = await receive.next();
  if (next.done) break;
  const message = JSON.parse(next.value);
  if (message.id === "approval") {
    await record(message.result?.decision);
    if (!hold) send({jsonrpc:"2.0", method:"turn/completed", params:{turn:{id:"turn-1",status:"completed"}}});
  } else if (message.method === "thread/start" || message.method === "thread/resume") {
    answer(message.id, {thread:{id:"thread-1"}});
  } else if (message.method === "turn/start") {
    if (crashFirst) await record(message.params.input[0].text);
    else await record("turn/start");
    answer(message.id, {turn:{id:"turn-1"}});
    if (crashFirst && isFirstChild) process.exit(1);
    send({jsonrpc:"2.0", method:"turn/started", params:{threadId:"thread-1", turn:{id:"turn-1", status:"inProgress", items:[]}}});
    send({jsonrpc:"2.0", id:"approval", method:"item/commandExecution/requestApproval", params:{itemId:"tool-1"}});
  } else if (message.method === "turn/interrupt") {
    await record(message.params.turnId);
    if (!hold) answer(message.id, {});
  } else if (message.id !== undefined) {
    answer(message.id, {});
  }
}
`;

type FixtureMode = "respond" | "hold" | "crash-first";

async function startBridge(home: string, mode: FixtureMode): Promise<Bun.Subprocess<"pipe", "pipe", "pipe">> {
  const binary = `${home}/codex`;
  await Bun.write(binary, `#!${process.execPath}\n${CODEX}`);
  const changedMode = await Bun.spawn(["chmod", "0700", binary]).exited;
  if (changedMode !== 0) {
    throw new Error("could not make the Codex test peer executable");
  }
  const env = Object.fromEntries([
    ...CREDENTIALS.map((name): readonly [string, string] => [name, "fixture-value"]),
    ["HOME", home],
    ["PATH", FIXTURE_PATH],
    ["FIXTURE_MODE", mode],
    ["FIXTURE_ENV_FILE", `${home}/env.json`],
    ["FIXTURE_TRACE_FILE", `${home}/trace.json`],
  ]);
  env[HOST_SELECTOR] = "FIXTURE_HOST_KEY";
  return Bun.spawn([process.execPath, PIPE, "--codex", `--codex-bin=${binary}`, "--session-id=fixture"], {
    cwd: home,
    env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
}

async function waitForOutput(lines: AsyncIterator<string>, text: string): Promise<void> {
  const next = await lines.next();
  if (next.done === true) {
    throw new Error(`Codex bridge ended before writing ${text}`);
  }
  if (!next.value.includes(text)) {
    await waitForOutput(lines, text);
  }
}

function outputOf(bridge: BridgeTest["bridge"]): AsyncIterator<string> {
  return linesOfBytes(bytesOfReadable(bridge.stdout));
}

interface BridgeTest {
  readonly home: string;
  readonly bridge: Bun.Subprocess<"pipe", "pipe", "pipe">;
  readonly record: string;
}

async function withBridge(mode: FixtureMode, run: (testBridge: BridgeTest) => Promise<void>): Promise<void> {
  const home = `/tmp/seatd-codex-process-${crypto.randomUUID()}`;
  const bridge = await startBridge(home, mode);
  const record = `${home}/.claude/sessions/${bridge.pid}.json`;
  try {
    await run({ home, bridge, record });
  } finally {
    if (bridge.exitCode === null && bridge.signalCode === null) {
      bridge.kill("SIGKILL");
      await bridge.exited;
    }
    if (mode === "hold" && (await Bun.file(`${home}/env.json`).exists())) {
      const child = await readChild(home);
      if (isAlive(child.pid)) {
        process.kill(child.pid, "SIGKILL");
      }
    }
    await Bun.spawn(["rm", "-rf", home]).exited;
  }
}

function sendUser(bridge: BridgeTest["bridge"], text = "Run the fixture"): void {
  const line = JSON.stringify({ type: "user", message: { role: "user", content: text } });
  bridge.stdin.write(`${line}\n`);
  bridge.stdin.flush();
}

interface ChildEnv {
  readonly keys: readonly string[];
  readonly path: string;
  readonly pid: number;
}

async function readChild(home: string): Promise<ChildEnv> {
  return await Bun.file(`${home}/env.json`).json();
}

function isAlive(pid: number): boolean {
  try {
    return process.kill(pid, 0);
  } catch (error: unknown) {
    if (error instanceof Error && "code" in error) {
      if (error.code === "ESRCH") {
        return false;
      }
      if (error.code === "EPERM") {
        return true;
      }
    }
    throw error;
  }
}

test.each([
  ["EOF", 0],
  ["SIGTERM", SIGTERM_EXIT],
  ["SIGINT", SIGINT_EXIT],
  ["SIGHUP", SIGHUP_EXIT],
  ["SIGQUIT", SIGQUIT_EXIT],
] as const)("%s declines a waiting approval and removes the session record", async (end, code) => {
  await withBridge("respond", async ({ bridge, home, record }) => {
    sendUser(bridge);
    await waitForOutput(outputOf(bridge), '"subtype":"can_use_tool"');
    const env = await readChild(home);
    expect(env.path).toBe(FIXTURE_PATH);
    expect(env.keys).toContain("PATH");
    for (const name of CREDENTIALS) {
      expect(env.keys).not.toContain(name);
    }
    expect(await Bun.file(record).exists()).toBe(true);
    if (end === "EOF") {
      await bridge.stdin.end();
    } else {
      bridge.kill(end);
    }
    expect(await bridge.exited).toBe(code);
    expect(await Bun.file(`${home}/trace.json`).json()).toContain("decline");
    expect(await Bun.file(record).exists()).toBe(false);
  });
});

test("user lines immediately before EOF still reach Codex and approvals after EOF are declined", async () => {
  await withBridge("respond", async ({ bridge, home, record }) => {
    const stdout = new Response(bridge.stdout).text();
    sendUser(bridge);
    sendUser(bridge);
    await bridge.stdin.end();
    expect(await bridge.exited).toBe(0);
    expect(await Bun.file(`${home}/trace.json`).json()).toEqual([
      "turn/start",
      "decline",
      "turn/start",
      "decline",
    ]);
    expect(await stdout).not.toContain('"subtype":"can_use_tool"');
    expect(await Bun.file(record).exists()).toBe(false);
  });
});

test("after EOF, queued turns restart Codex if its first child dies during a turn", async () => {
  await withBridge("crash-first", async ({ bridge, home, record }) => {
    const stdout = new Response(bridge.stdout).text();
    sendUser(bridge, "one");
    sendUser(bridge, "two");
    sendUser(bridge, "three");
    await bridge.stdin.end();

    expect(await bridge.exited).toBe(0);
    const trace: readonly (number | string)[] = await Bun.file(`${home}/trace.json`).json();
    expect(trace).toEqual([
      expect.any(Number),
      "one",
      expect.any(Number),
      "two",
      "decline",
      "three",
      "decline",
    ]);
    expect(trace[0]).not.toBe(trace[2]);
    expect(await stdout).not.toContain('"subtype":"can_use_tool"');
    expect(await Bun.file(record).exists()).toBe(false);
  });
});

test.each(["deadline", "second signal"] as const)(
  "%s kills an unresponsive Codex child and removes the record",
  async (force) => {
    await withBridge("hold", async ({ bridge, home, record }) => {
      sendUser(bridge);
      const output = outputOf(bridge);
      await waitForOutput(output, '"subtype":"can_use_tool"');
      const { pid } = await readChild(home);
      expect(isAlive(pid)).toBe(true);
      expect(await Bun.file(record).exists()).toBe(true);
      bridge.kill("SIGTERM");
      if (force === "second signal") {
        await waitForOutput(output, '"type":"control_cancel_request"');
        bridge.kill("SIGINT");
      }
      expect(await bridge.exited).toBe(SIGTERM_EXIT);
      expect(await Bun.file(record).exists()).toBe(false);
      await waitUntil(() => !isAlive(pid));
      expect(isAlive(pid)).toBe(false);
    });
  },
);

test("the pipe finds a translator session record under HOME when CLAUDE_CONFIG_DIR is empty", async () => {
  const home = `/tmp/seatd-codex-session-record-${crypto.randomUUID()}`;
  const { pid } = process;
  await Bun.write(
    `${home}/.claude/sessions/${pid}.json`,
    JSON.stringify({ sessionId: "translator-session" }),
  );
  try {
    const env: Readonly<Record<string, string>> = Object.fromEntries([
      ["HOME", home],
      ["CLAUDE_CONFIG_DIR", ""],
    ]);
    expect(await pipeBindings.process.sessionIdOfPid(env, pid)).toBe("translator-session");
  } finally {
    await Bun.spawn(["rm", "-rf", home]).exited;
  }
});

test("the Codex app-server child receives none of the translator's Claude credentials", async () => {
  const answer = await probeChildEnv(
    (binary, env) =>
      startCodexProcess(
        { launch: parseClaudeArgs([]), mcpServers: [] },
        { binary, cwd: "/tmp", env, children: new Set() },
      ).connection,
  );
  expect(answer).toEqual({ kind: "result", result: { present: ["SEATD_TEST_KEEP"] } });
});
