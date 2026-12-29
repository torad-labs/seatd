import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { createMemoryLogger, type MemoryLogger } from "@seatd/host/logger.memory";
import { AUTHENTICATED_IDLE_TIMEOUT_MS } from "@seatd/protocol/limits";
import type { SeatRow } from "@seatd/protocol/verb-results-roster";
import { openStorage } from "#composition/daemon-storage.ts";
import type { TerminalStamp } from "#features/seats/episode.repository.ts";
import { PIPE_LIVENESS_POLL_MS } from "#features/seats/seat-pipes.service.ts";
import { parseSeatName } from "#kernel/seat-name.ts";
import { awaitDelivery, awaitSeatGone, awaitValue } from "./_awaits.ts";
import { createCleanups } from "./_cleanups.ts";
import { childEnvironment, LONG_TEST_TIMEOUT_MS } from "./_cli.ts";
import { type BootedDaemon, type DaemonHome, unwrap } from "./_harness.ts";
import { absolute, memoryHolder, memoryHolderRig } from "./_memory-holder-rig.ts";
import { DESKTOP_FIRST } from "./_pipe-desktop.ts";
import { turnTo } from "./_pipe-turn.ts";
import { awaitFile, awaitPidGone, PID_POLL_MS } from "./_process-waits.ts";
import { makeReconnectingPipe } from "./_reconnecting-pipe.ts";

/*
 * Real daemon + real `seatd-pipe` regression tests for exit-report races:
 * 1. After an idle-timeout disconnect and reconnect, the authenticated held-seat refresh gives the daemon the
 *    connection to go by, so polls between child death and a held-up launcher's exit report do not stamp VANISHED.
 * 2. A late turn sent while a Desktop `seatd-pipe` worker is blocked draining final output after child exit is
 *    refused cleanly (`failed`, retryable), never `unverifiable` (`takenUnconfirmed`).
 */

const PIPE_ENTRY = Bun.fileURLToPath(new URL("../../pipe/src/main.ts", import.meta.url));
const PIPE_BINDINGS = Bun.fileURLToPath(
  new URL("../../pipe/src/composition/pipe-bindings.ts", import.meta.url),
);
const PIPE_PLATFORM = Bun.fileURLToPath(new URL("../../pipe/src/composition/platform.ts", import.meta.url));
const PIPE_PROCESS_ADAPTER = Bun.fileURLToPath(
  new URL("../../pipe/src/pipe/pipe-process.adapter.ts", import.meta.url),
);
const PIPE_RUN_SERVICE = Bun.fileURLToPath(
  new URL("../../pipe/src/pipe/pipe-run.service.ts", import.meta.url),
);
const SEAT = "worker-grace";
const DESKTOP_SEAT = "desk-drain";
const GROUP = "workers";
const SIGKILL_EXIT = 137;
const MISSING_EXIT_LINE = "with no exit reported";
const EXECUTABLE = "755";
const HOST_SESSION_VAR = "CLAUDE_CODE_HOST_SESSION_ID";
const HOST_SESSION_ID = "local_2c9c7404-6835-4311-8fff-b11ab2550f99";
const HOLD_DRAIN_SENTINEL = "hold-drain";
const POLL_SETTLE_MS = 100;
/** How many polls find the child gone while its launcher is held up. */
const POLLS_HELD_UP = 4;
const ENDED_STATES: readonly string[] = ["actuated", "confirmed", "unverifiable", "failed"];

const cleanups = createCleanups();
afterEach(cleanups.runAll);
const rig = memoryHolderRig(cleanups);

function launchWorker(
  home: DaemonHome,
  command: readonly string[],
  options: {
    readonly seat?: string;
    readonly env?: readonly (readonly [string, string])[];
    /** What Bun runs as seatd-pipe, with its own arguments; absent, seatd-pipe itself. */
    readonly entry?: readonly string[];
  } = {},
): Bun.Subprocess<"pipe", "pipe", "pipe"> {
  const seat = options.seat ?? SEAT;
  let envOptions: { readonly env?: readonly (readonly [string, string])[] } = {};
  if (options.env !== undefined) {
    envOptions = { env: options.env };
  }
  const child = Bun.spawn(
    [
      process.execPath,
      ...(options.entry ?? [PIPE_ENTRY]),
      "--name",
      seat,
      "--group",
      GROUP,
      "--",
      ...command,
    ],
    {
      cwd: home.dir,
      env: childEnvironment(envOptions, home.rootDir),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  cleanups.add(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        process.kill(child.pid, "SIGCONT");
      } catch (error: unknown) {
        if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) {
          throw error;
        }
      }
      child.kill("SIGKILL");
    }
  });
  return child;
}

async function liveRow(daemon: BootedDaemon, seat: string): Promise<SeatRow> {
  return await awaitValue(
    daemon,
    async () => {
      const row = unwrap(await daemon.host.list()).seats.find((entry) => entry.seat === seat);
      if (row?.isPipe === true && row.pid !== undefined && row.pid > 0 && !row.hasExited) {
        return row;
      }
    },
    { what: `pipe seat ${seat} live in list` },
  );
}

async function latestStamp(home: DaemonHome, seat: string): Promise<TerminalStamp | undefined> {
  await using stack = new AsyncDisposableStack();
  const storage = openStorage(
    {
      kind: "sqlite",
      databasePath: absolute(`${home.rootDir}/seatd.db`),
      logger: createMemoryLogger(),
      now: () => Date.now(),
    },
    stack,
  );
  return storage.episodes.latestOf(unwrap(parseSeatName(seat)))?.terminal;
}

function missingExitWarnings(logger: MemoryLogger): readonly string[] {
  return logger
    .lines()
    .map((line) => line.message)
    .filter((message) => message.includes(MISSING_EXIT_LINE));
}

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
    `    while (!(await Bun.file(releasePath).exists())) await Bun.sleep(${PID_POLL_MS});`,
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

function spawnDrainingDesktop(
  home: DaemonHome,
  files: Awaited<ReturnType<typeof makeDrainHoldFiles>>,
): Bun.Subprocess<"pipe", "pipe", "pipe"> {
  const args = [files.entry, files.marker, files.release, "--name", DESKTOP_SEAT, "--group", GROUP];
  const desktop = Bun.spawn([process.execPath, ...args, "--", files.program], {
    cwd: home.dir,
    env: childEnvironment({ env: [[HOST_SESSION_VAR, HOST_SESSION_ID]] }, home.rootDir),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  cleanups.add(() => {
    if (desktop.exitCode === null && desktop.signalCode === null) {
      desktop.kill("SIGKILL");
    }
  });
  return desktop;
}

test(
  "a plain seatd-pipe worker held up past several polls after an idle reconnect has its exit recorded",
  async () => {
    const home = await rig.freshHome();
    const logger = createMemoryLogger();
    const daemon = await rig.bootOver(home, memoryHolder(), { logger });
    const pipe = await makeReconnectingPipe(home.dir);
    const worker = launchWorker(home, ["/bin/sh", "-c", "sleep 60"], { entry: [pipe.entry, pipe.marker] });
    const before = await liveRow(daemon, SEAT);

    daemon.root.clock.advance(AUTHENTICATED_IDLE_TIMEOUT_MS + 1);
    // seatd-pipe connects again after its 1 s delay and registers the held seat, while the manual clock holds still.
    await awaitFile(pipe.marker);
    const host = await daemon.connect(daemon.hostToken);
    cleanups.add(() => host.close());

    process.kill(worker.pid, "SIGSTOP");
    try {
      process.kill(before.pid, "SIGKILL");
      await awaitPidGone(before.pid);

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
    await awaitSeatGone({ root: daemon.root, host }, SEAT, {
      what: "SIGKILL worker leaving list once reported",
    });
    expect(await latestStamp(home, SEAT)).toMatchObject({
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
    const desktop = spawnDrainingDesktop(home, files);
    desktop.stdin.write(`${DESKTOP_FIRST}\n`);
    await desktop.stdin.flush();

    const row = await liveRow(daemon, DESKTOP_SEAT);
    expect(await turnTo(daemon, { seat: DESKTOP_SEAT, words: "trigger" })).toBe("actuated");

    // Wait for the child to exit and `desktop.write` to pause inside drainOutput().
    await awaitFile(files.marker);
    await awaitPidGone(row.pid);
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
    await awaitSeatGone(daemon, DESKTOP_SEAT, { what: "draining Desktop worker leaving list" });

    const delivered = await awaitDelivery(daemon, late.messageId, { states: ENDED_STATES });
    expect(delivered.state).toBe("failed");
    expect((await latestStamp(home, DESKTOP_SEAT))?.exit).toEqual({ code: 0, signal: undefined });
    expect(missingExitWarnings(logger)).toEqual([]);
  },
  LONG_TEST_TIMEOUT_MS,
);
