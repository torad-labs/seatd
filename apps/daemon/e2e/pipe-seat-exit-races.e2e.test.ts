import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { createMemoryLogger } from "@seatd/host/logger.memory";
import { AUTHENTICATED_IDLE_TIMEOUT_MS } from "@seatd/protocol/limits";
import { PIPE_LIVENESS_POLL_MS } from "#features/seats/seat-pipes.service.ts";
import { awaitAlive, awaitDelivery, awaitPipeRow } from "./_awaits.ts";
import { createCleanups } from "./_cleanups.ts";
import { LONG_TEST_TIMEOUT_MS } from "./_cli.ts";
import { unwrap } from "./_harness.ts";
import { memoryHolder, memoryHolderRig } from "./_memory-holder-rig.ts";
import { DESKTOP_FIRST } from "./_pipe-desktop.ts";
import { turnTo } from "./_pipe-turn.ts";
import { latestStamp, missingExitWarnings, workerLauncher } from "./_pipe-worker.ts";
import { isRunning, waitUntil } from "./_real-holder.ts";
import {
  makeReconnectingPipe,
  PIPE_BINDINGS,
  PIPE_PLATFORM,
  PIPE_PROCESS_ADAPTER,
  PIPE_RUN_SERVICE,
} from "./_reconnecting-pipe.ts";

/*
 * Real daemon + real `seatd-pipe` regression tests for exit-report races:
 * 1. After an idle-timeout disconnect and reconnect, the authenticated held-seat refresh gives the daemon the
 *    connection to go by, so polls between child death and a held-up launcher's exit report do not stamp VANISHED.
 * 2. A late turn sent while a Desktop `seatd-pipe` worker is blocked draining final output after child exit is
 *    refused cleanly (`failed`, retryable), never `unverifiable` (`takenUnconfirmed`).
 */

const SEAT = "worker-grace";
const DESKTOP_SEAT = "desk-drain";
const SIGKILL_EXIT = 137;
const EXECUTABLE = "755";
const HOST_SESSION_VAR = "CLAUDE_CODE_HOST_SESSION_ID";
const HOST_SESSION_ID = "local_2c9c7404-6835-4311-8fff-b11ab2550f99";
const HOLD_DRAIN_SENTINEL = "hold-drain";
/** How often the held launcher looks for its release. */
const RELEASE_POLL_MS = 10;
const POLL_SETTLE_MS = 100;
/** How many polls find the child gone while its launcher is held up. */
const POLLS_HELD_UP = 4;
const ENDED_STATES: readonly string[] = ["actuated", "confirmed", "unverifiable", "failed"];

const cleanups = createCleanups();
afterEach(cleanups.runAll);
const rig = memoryHolderRig(cleanups);
const launchWorker = workerLauncher(cleanups, SEAT);

async function makeDrainHoldFiles(dir: string): Promise<{
  readonly entry: string;
  readonly marker: string;
  readonly release: string;
  readonly program: string;
}> {
  const marker = `${dir}/draining`;
  const release = `${dir}/release`;
  const entry = `${dir}/draining-pipe.ts`;
  const scriptPath = `${dir}/burst.ts`;
  const program = `${dir}/claude`;
  const entrySource = [
    `import { pipeBindings } from ${JSON.stringify(PIPE_BINDINGS)};`,
    `import { pipeHost } from ${JSON.stringify(PIPE_PLATFORM)};`,
    `import { createPipeProcessDeps } from ${JSON.stringify(PIPE_PROCESS_ADAPTER)};`,
    `import { runPipe } from ${JSON.stringify(PIPE_RUN_SERVICE)};`,
    "const [markerPath, releasePath, ...args] = Bun.argv.slice(2);",
    "const deps = createPipeProcessDeps(pipeHost(), pipeBindings.process);",
    "const decoder = new TextDecoder();",
    "let isHolding = false;",
    "const { desktop } = deps;",
    "const write = async (bytes: Uint8Array): Promise<void> => {",
    `  if (!isHolding && markerPath && releasePath && decoder.decode(bytes).includes(${JSON.stringify(HOLD_DRAIN_SENTINEL)})) {`,
    "    isHolding = true;",
    '    await Bun.write(markerPath, "draining");',
    `    while (!(await Bun.file(releasePath).exists())) await Bun.sleep(${RELEASE_POLL_MS});`,
    "  }",
    "  await desktop?.write(bytes);",
    "};",
    "process.exit(await runPipe(args, { ...deps, ...(desktop !== undefined && { desktop: { ...desktop, write } }) }));",
  ].join("\n");
  const childSource = [
    'const decoder = new TextDecoder(); let buffer = "";',
    'for await (const chunk of Bun.stdin.stream()) { buffer += decoder.decode(chunk, { stream: true }); if (buffer.includes("trigger")) break; }',
    `process.stdout.write(JSON.stringify({ type: "assistant", state: ${JSON.stringify(HOLD_DRAIN_SENTINEL)} }) + "\\n");`,
  ].join("\n");
  await Bun.write(entry, entrySource);
  await Bun.write(scriptPath, childSource);
  const quoted = [process.execPath, scriptPath].map((word) => `'${word}'`).join(" ");
  await Bun.write(program, `#!/bin/sh\nexec ${quoted}\n`);
  await Bun.spawn(["chmod", EXECUTABLE, program]).exited;
  return { entry, marker, release, program };
}

test(
  "a plain seatd-pipe worker held up past several polls after an idle reconnect has its exit recorded",
  async () => {
    const home = await rig.freshHome();
    const logger = createMemoryLogger();
    const daemon = await rig.bootOver(home, memoryHolder(), { logger });
    const pipe = await makeReconnectingPipe(home.dir);
    const worker = launchWorker(home, ["/bin/sh", "-c", "sleep 60"], { entry: [pipe.entry, pipe.marker] });
    const before = await awaitPipeRow(daemon, SEAT);

    daemon.root.clock.advance(AUTHENTICATED_IDLE_TIMEOUT_MS + 1);
    // seatd-pipe connects again after its 1 s delay and registers the held seat, while the manual clock holds still.
    await waitUntil(() => Bun.file(pipe.marker).exists(), "the worker to register again");
    const host = await daemon.connect(daemon.hostToken);
    cleanups.add(() => host.close());

    process.kill(worker.pid, "SIGSTOP");
    try {
      process.kill(before.pid, "SIGKILL");
      await waitUntil(async () => !(await isRunning(before.pid)), "the killed child to end");

      for (let poll = 0; poll < POLLS_HELD_UP; poll += 1) {
        daemon.root.clock.advance(PIPE_LIVENESS_POLL_MS);
        await Bun.sleep(POLL_SETTLE_MS);
      }

      const stillListed = unwrap(await host.list()).seats.find((entry) => entry.seat === SEAT);
      expect(stillListed?.hasExited).toBe(false);
      expect(missingExitWarnings(logger)).toEqual([]);
    } finally {
      process.kill(worker.pid, "SIGCONT");
    }

    expect(await worker.exited).toBe(SIGKILL_EXIT);
    await awaitAlive({ root: daemon.root, host }, SEAT, { isAlive: false });
    expect(await latestStamp(home.rootDir, SEAT)).toMatchObject({
      reason: "faultTruncated",
      exit: { code: undefined, signal: "SIGKILL" },
    });
    expect(missingExitWarnings(logger)).toEqual([]);
  },
  LONG_TEST_TIMEOUT_MS,
);

test(
  "a late turn sent while a Desktop seatd-pipe worker drains final output is refused retryably, not unverifiable",
  async () => {
    const home = await rig.freshHome();
    const logger = createMemoryLogger();
    const daemon = await rig.bootOver(home, memoryHolder(), { logger });
    const binDir = `${home.dir}/burst-bin`;
    await Bun.spawn(["mkdir", "-p", binDir]).exited;
    const files = await makeDrainHoldFiles(binDir);
    const desktop = launchWorker(home, [files.program], {
      seat: DESKTOP_SEAT,
      env: [[HOST_SESSION_VAR, HOST_SESSION_ID]],
      entry: [files.entry, files.marker, files.release],
    });
    desktop.stdin.write(`${DESKTOP_FIRST}\n`);
    await desktop.stdin.flush();

    const row = await awaitPipeRow(daemon, DESKTOP_SEAT);
    expect(await turnTo(daemon, { seat: DESKTOP_SEAT, words: "trigger" })).toBe("actuated");

    // Wait for the child to exit and `desktop.write` to pause inside drainOutput().
    await waitUntil(() => Bun.file(files.marker).exists(), "the Desktop worker to drain");
    await waitUntil(async () => !(await isRunning(row.pid)), "the Desktop child to end");
    await Bun.sleep(POLL_SETTLE_MS);
    expect(desktop.exitCode).toBeNull();

    const late = unwrap(
      await daemon.host.sendMessage({
        seat: DESKTOP_SEAT,
        text: "late after child exit",
        delivery: "terminal",
        verbatim: true,
      }),
    );
    expect(desktop.exitCode).toBeNull();

    await Bun.write(files.release, "go");
    await new Response(desktop.stdout).text();
    expect(await desktop.exited).toBe(0);
    await awaitAlive(daemon, DESKTOP_SEAT, { isAlive: false });

    const delivered = await awaitDelivery(daemon, late.messageId, { states: ENDED_STATES });
    expect(delivered.state).toBe("failed");
    expect((await latestStamp(home.rootDir, DESKTOP_SEAT))?.exit).toEqual({ code: 0, signal: undefined });
    expect(missingExitWarnings(logger)).toEqual([]);
  },
  LONG_TEST_TIMEOUT_MS,
);
