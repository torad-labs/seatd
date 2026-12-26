import { expect, test } from "bun:test";
import { controlLine } from "../acp/_acp-fake.ts";
import { bytesOfReadable, linesOfBytes } from "../acp/acp-files.adapter.ts";

/*
 * A connector change through the real bridge and real processes: the Codex running is ended, and only once it has gone
 * is the next one launched, with the servers the session then has. The Codex binary is a stub that notes each launch.
 */

const PIPE = Bun.fileURLToPath(new URL("../main.ts", import.meta.url));
/** Ends some time after it is told to, as Codex does, and notes at its start whether the one before it still ran. */
const CODEX_STUB = `const log = Bun.env.HOME + "/launches.jsonl";
const before = await Bun.file(log).exists() ? (await Bun.file(log).text()).trim().split("\\n").map((line) => JSON.parse(line)) : [];
const runs = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const servers = process.argv.flatMap((arg) => /^mcp_servers[.](\\w+)[.]command=/.exec(arg)?.[1] ?? []);
const launch = { pid: process.pid, cwd: process.cwd(), servers, wasOverlapping: before.some(({ pid }) => runs(pid)) };
await Bun.write(log, [...before, launch].map((line) => JSON.stringify(line) + "\\n").join(""));
process.on("SIGTERM", () => setTimeout(() => process.exit(0), 100));
setInterval(() => {}, 10_000);
for await (const line of console) {
  const { id, method } = JSON.parse(line);
  if (id !== undefined) {
    const result = method.startsWith("thread/") ? { thread: { id: "thread-1" } } : {};
    console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
  }
}
`;

async function readUntil(lines: AsyncIterator<string>, text: string): Promise<string> {
  const next = await lines.next();
  if (next.done === true) {
    throw new Error(`the bridge ended before writing ${text}`);
  }
  if (next.value.includes(text)) {
    return next.value;
  }
  return readUntil(lines, text);
}

interface Bridge {
  readonly home: string;
  /** Sends Desktop's request `id` and returns the line that answers it. */
  ask(id: string, request: Parameters<typeof controlLine>[1]): Promise<string>;
  /** Closes the bridge's input and returns what the Codex binary noted of each launch. */
  end(): Promise<readonly unknown[]>;
}

/** Runs the real bridge in the folder `first` of a home of its own, for as long as `use` takes. */
async function withBridge(use: (bridge: Bridge) => Promise<void>): Promise<void> {
  const home = `/tmp/seatd-codex-restart-${crypto.randomUUID()}`;
  const binary = `${home}/codex`;
  await Bun.write(binary, `#!${process.execPath}\n${CODEX_STUB}`);
  await Bun.spawn(["chmod", "0700", binary]).exited;
  await Bun.spawn(["mkdir", `${home}/first`, `${home}/second`]).exited;
  const env = Object.fromEntries([
    ["HOME", home],
    ["PATH", process.env.PATH ?? "/usr/bin:/bin"],
  ]);
  const bridge = Bun.spawn([process.execPath, PIPE, "--codex", `--codex-bin=${binary}`], {
    cwd: `${home}/first`,
    env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
  });
  const lines = linesOfBytes(bytesOfReadable(bridge.stdout));
  try {
    await use({
      home,
      ask: (id: string, request: Parameters<typeof controlLine>[1]): Promise<string> => {
        bridge.stdin.write(`${JSON.stringify(controlLine(id, request))}\n`);
        return readUntil(lines, `"request_id":"${id}"`);
      },
      end: async (): Promise<readonly unknown[]> => {
        await bridge.stdin.end();
        await bridge.exited;
        const launches = (await Bun.file(`${home}/launches.jsonl`).text()).trim().split("\n");
        return launches.map((line) => JSON.parse(line));
      },
    });
  } finally {
    if (bridge.exitCode === null && bridge.signalCode === null) {
      bridge.kill("SIGKILL");
      await bridge.exited;
    }
    await Bun.spawn(["rm", "-rf", home]).exited;
  }
}

const ONE = { command: "/bin/one" };
const TWO = { command: "/bin/two" };

test("a connector added to a running session launches Codex with it once the Codex before it has gone", async () => {
  await withBridge(async (bridge) => {
    await bridge.ask("init", { subtype: "initialize", mcpServers: { one: ONE } });
    const added = await bridge.ask("servers", {
      subtype: "mcp_set_servers",
      servers: { one: ONE, two: TWO },
    });
    expect(added).toContain('"added":["two"]');
    expect(await bridge.end()).toMatchObject([
      { servers: ["one"], wasOverlapping: false },
      { servers: ["one", "two"], wasOverlapping: false },
    ]);
  });
});

test("a session moved out of a folder that is then deleted still restarts Codex, in the folder it moved to", async () => {
  await withBridge(async (bridge) => {
    await bridge.ask("init", { subtype: "initialize", mcpServers: { one: ONE } });
    const moved = await bridge.ask("move", { subtype: "set_cwd", path: `${bridge.home}/second` });
    const { cwd } = JSON.parse(moved).response.response;
    expect(await Bun.spawn(["rmdir", `${bridge.home}/first`]).exited).toBe(0);
    const added = await bridge.ask("servers", {
      subtype: "mcp_set_servers",
      servers: { one: ONE, two: TWO },
    });
    expect(added).toContain('"subtype":"success"');
    expect(await bridge.end()).toMatchObject([{ servers: ["one"] }, { servers: ["one", "two"], cwd }]);
  });
});
