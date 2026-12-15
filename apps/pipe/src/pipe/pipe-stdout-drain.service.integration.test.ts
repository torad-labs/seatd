import { expect, test } from "bun:test";
import { pipeBindings } from "../composition/pipe-bindings.ts";
import { hostDeps } from "./_pipe-host.ts";
import { CALLER_ENV, inScene, PROGRAM, PROGRAM_ARGS, SCOPE, until } from "./_pipe-scene.ts";
import { cliArgv, switchPlan, wireHost } from "./_pipe-switch-scene.ts";
import { DESKTOP_SESSION } from "./_pipe-turn-scene.ts";
import { runPipe } from "./pipe-run.service.ts";

/*
 * Integration tests for complete stdout draining on child exit and stdout write backpressure (Astra #1):
 * proves that large final output bursts (1 MiB in local & seated runs, and 2 MiB across a real OS pipe
 * with immediate process.exit) arrive completely intact with zero truncation under slow readers.
 */

const HOST_SESSION_VARIABLE = "CLAUDE_CODE_HOST_SESSION_ID";
const BURST_LINES = 256;
const LINE_PAYLOAD_BYTES = 4096;
const REAL_PIPE_CHUNKS = 32;
const REAL_PIPE_CHUNK_BYTES = 65_536;
const EXPECTED_REAL_PIPE_BYTES: number = REAL_PIPE_CHUNKS * REAL_PIPE_CHUNK_BYTES;
const SLOW_WRITE_DELAY_MS = 1;
const SLOW_READ_DELAY_MS = 2;

function buildBurstLines(): string[] {
  const payload = "x".repeat(LINE_PAYLOAD_BYTES);
  const lines: string[] = [];
  for (let index = 0; index < BURST_LINES; index += 1) {
    lines.push(`{"type":"assistant","seq":${index},"text":"${payload}"}`);
  }
  return lines;
}

test("drains a 1 MiB final output burst completely before returning exit code in a local Desktop run", async () => {
  const env = { ...CALLER_ENV, [HOST_SESSION_VARIABLE]: DESKTOP_SESSION };
  const { host, deps } = hostDeps(env);
  const chunks: string[] = [];
  const decoder = new TextDecoder();
  const slowDeps = {
    ...deps,
    connect: () => Promise.resolve({ ok: false as const, error: "daemon unavailable" }),
    desktop: {
      ...pipeBindings.process.desktop,
      write: async (bytes: Uint8Array): Promise<void> => {
        await Bun.sleep(SLOW_WRITE_DELAY_MS);
        chunks.push(decoder.decode(bytes, { stream: true }));
      },
    },
  };

  const running = runPipe(["--", PROGRAM, ...PROGRAM_ARGS], slowDeps);
  await until(() => host.started.length === 1, "local child started");
  const [child] = host.started;
  const burst = buildBurstLines();
  for (const line of burst) {
    child?.say(line);
  }
  child?.end({ code: 0, signal: undefined });
  expect(await running).toBe(0);

  const received = chunks
    .join("")
    .split("\n")
    .filter((line) => line.length > 0);
  expect(received).toHaveLength(BURST_LINES);
  expect(received[0]).toBe(burst[0]);
  expect(received.at(-1)).toBe(burst.at(-1));
});

test("drains a 1 MiB final output burst completely before returning exit code in a seated Desktop run", async () => {
  await inScene({ pipeSpawn: switchPlan(PROGRAM, PROGRAM_ARGS) }, async ({ daemon, host, deps }) => {
    wireHost(host);
    const chunks: string[] = [];
    const decoder = new TextDecoder();
    const slowDeps = {
      ...deps,
      env: { ...deps.env, [HOST_SESSION_VARIABLE]: DESKTOP_SESSION },
      desktop: {
        ...pipeBindings.process.desktop,
        write: async (bytes: Uint8Array): Promise<void> => {
          await Bun.sleep(SLOW_WRITE_DELAY_MS);
          chunks.push(decoder.decode(bytes, { stream: true }));
        },
      },
    };

    const running = runPipe(cliArgv(daemon.root, PROGRAM, PROGRAM_ARGS), slowDeps);
    await until(() => host.started.length === 1 && daemon.reports().length === 1, "seated child started");
    const [child] = host.started;
    child?.moveTo(SCOPE);
    const burst = buildBurstLines();
    for (const line of burst) {
      child?.say(line);
    }
    child?.end({ code: 0, signal: undefined });
    expect(await running).toBe(0);

    const received = chunks
      .join("")
      .split("\n")
      .filter((line) => line.length > 0);
    expect(received).toHaveLength(BURST_LINES);
    expect(received[0]).toBe(burst[0]);
    expect(received.at(-1)).toBe(burst.at(-1));
  });
});

test("writeStdoutWithBackpressure delivers a 2 MiB burst intact over a real OS pipe before immediate process.exit", async () => {
  const adapterUrl = Bun.fileURLToPath(new URL("./pipe-output-writer.adapter.ts", import.meta.url));
  const script = [
    `import { writeStdoutWithBackpressure } from ${JSON.stringify(adapterUrl)};`,
    `const chunk = new Uint8Array(${REAL_PIPE_CHUNK_BYTES}).fill(0x41);`,
    `for (let i = 0; i < ${REAL_PIPE_CHUNKS}; i += 1) { await writeStdoutWithBackpressure(chunk); }`,
    "process.exit(0);",
  ].join("\n");
  const proc = Bun.spawn({
    cmd: [process.execPath, "-e", script],
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const reader = proc.stdout.getReader();
  let totalBytes = 0;
  let isDone = false;
  while (!isDone) {
    const read = await reader.read();
    if (read.done) {
      isDone = true;
    } else {
      totalBytes += read.value.length;
      await Bun.sleep(SLOW_READ_DELAY_MS);
    }
  }
  expect(await proc.exited).toBe(0);
  expect(totalBytes).toBe(EXPECTED_REAL_PIPE_BYTES);
});
