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
const launch = { pid: process.pid, servers, wasOverlapping: before.some(({ pid }) => runs(pid)) };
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

test("a connector added to a running session launches Codex with it once the Codex before it has gone", async () => {
  const home = `/tmp/seatd-codex-restart-${crypto.randomUUID()}`;
  const binary = `${home}/codex`;
  await Bun.write(binary, `#!${process.execPath}\n${CODEX_STUB}`);
  expect(await Bun.spawn(["chmod", "0700", binary]).exited).toBe(0);
  const env = Object.fromEntries([
    ["HOME", home],
    ["PATH", process.env.PATH ?? "/usr/bin:/bin"],
  ]);
  const bridge = Bun.spawn([process.execPath, PIPE, "--codex", `--codex-bin=${binary}`], {
    cwd: home,
    env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
  });
  try {
    const lines = linesOfBytes(bytesOfReadable(bridge.stdout));
    const one = { command: "/bin/one" };
    const two = { command: "/bin/two" };
    const send = (id: string, request: Parameters<typeof controlLine>[1]): unknown =>
      bridge.stdin.write(`${JSON.stringify(controlLine(id, request))}\n`);
    send("init", { subtype: "initialize", mcpServers: { one } });
    await readUntil(lines, '"request_id":"init"');
    send("servers", { subtype: "mcp_set_servers", servers: { one, two } });
    expect(await readUntil(lines, '"request_id":"servers"')).toContain('"added":["two"]');
    await bridge.stdin.end();
    expect(await bridge.exited).toBe(0);
    const launches = (await Bun.file(`${home}/launches.jsonl`).text()).trim().split("\n");
    expect(launches.map((line) => JSON.parse(line))).toMatchObject([
      { servers: ["one"], wasOverlapping: false },
      { servers: ["one", "two"], wasOverlapping: false },
    ]);
  } finally {
    if (bridge.exitCode === null && bridge.signalCode === null) {
      bridge.kill("SIGKILL");
      await bridge.exited;
    }
    await Bun.spawn(["rm", "-rf", home]).exited;
  }
});
