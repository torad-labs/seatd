import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { EXIT_CODE } from "../../cli/src/cli/exit-codes.policy.ts";
import { runSeatd } from "../../cli/src/cli/seatd-run.service.ts";
import { createCleanups } from "./_cleanups.ts";
import { lastSpecOf, recordingLauncher, scriptOf } from "./_harness.ts";
import { createRecording } from "./_recorded-process.ts";

/** A run's id as a launch reply names it. */
const SEAT_EPISODE = /^seat_[1-9]\d*$/u;
const cleanups = createCleanups();
afterEach(cleanups.runAll);

async function terminalCommand(
  root: string,
  request: { readonly command: string; readonly input: string },
): Promise<{ readonly code: number; readonly replies: unknown[]; readonly errors: string[] }> {
  const lines: string[] = [];
  const errors: string[] = [];
  const code = await runSeatd({
    argv: [request.command, "--root", root, "--json"],
    environment: {
      env: {},
      cwd: "/",
      isStdinTty: false,
      readStdin: async (): Promise<string> => request.input,
      output: {
        out: (line: string): void => {
          lines.push(line);
        },
        err: (line: string): void => {
          errors.push(line);
        },
      },
    },
  });
  return { code, replies: lines.map((line: string): unknown => JSON.parse(line)), errors };
}

async function expectNoSpawnTarget(root: string, seat: string): Promise<void> {
  for (const input of ["{", "[]", "null"]) {
    const run = await terminalCommand(root, { command: "spawn", input });
    expect(run.code).toBe(EXIT_CODE.usage);
    expect(run.replies).toEqual([
      { ok: false, command: "spawn", error: "USAGE", reason: "standard input must contain a JSON object" },
    ]);
  }
  const refused = await terminalCommand(root, {
    command: "respawn",
    input: JSON.stringify({ seat }),
  });
  expect(refused.code).toBe(EXIT_CODE.unknown);
  expect(refused.replies).toEqual([
    { ok: false, command: "respawn", error: "UNKNOWN_SEAT", reason: expect.stringContaining(seat) },
  ]);
}

// Terminal owners must be usable through the CLI without duplicating their protocol or exposing seat tokens.
function launchWithLog(root: string): ReturnType<typeof terminalCommand> {
  return terminalCommand(root, {
    command: "spawn",
    input: JSON.stringify({
      seat: "terminal-cli",
      provider: "claude",
      extraArgs: ["a; b", "$(literal)"],
      env: Object.fromEntries([
        ["KEEP", "kept"],
        ["OMIT", "removed"],
      ]),
      unsetEnv: ["OMIT"],
      remainOnExit: true,
    }),
  });
}

test("malformed spawns leave no respawn target; a valid launch preserves literal argv and its chosen log sink", async () => {
  const recording = createRecording();
  const text = "exact output\r\n";
  const daemon = await cleanups.startDaemon({
    launcher: recordingLauncher(recording, { scriptFor: scriptOf([text]) }),
  });
  const root = daemon.home.rootDir;
  await expectNoSpawnTarget(root, "terminal-cli");

  const spawn = await launchWithLog(root);
  expect(spawn.code).toBe(EXIT_CODE.ok);
  expect(spawn.replies).toEqual([
    {
      ok: true,
      command: "spawn",
      result: { seat: "terminal-cli", pid: expect.any(Number), episode: expect.stringMatching(SEAT_EPISODE) },
    },
  ]);
  const launched = lastSpecOf(recording, "terminal-cli");
  expect(launched.args).toEqual(["a; b", "$(literal)", "--name", "terminal-cli"]);
  expect(launched.env.KEEP).toBe("kept");
  expect(launched.env.OMIT).toBeUndefined();
  // Beside the root, never in it: the daemon writes no seat output into its own folder.
  const path = `${daemon.home.dir}/cli-output.log`;
  const logged = await terminalCommand(root, {
    command: "logOutput",
    input: JSON.stringify({ seat: "terminal-cli", path }),
  });
  expect(logged.replies).toEqual([
    { ok: true, command: "logOutput", result: { seat: "terminal-cli", outputLog: path } },
  ]);
  expect((await daemon.host.write({ seat: "terminal-cli", bytes: "next\n" })).ok).toBe(true);
  expect(await Bun.file(path).text()).toBe(text);
  const stopped = await terminalCommand(root, {
    command: "logOutput",
    input: JSON.stringify({ seat: "terminal-cli" }),
  });
  expect(stopped.replies).toEqual([
    { ok: true, command: "logOutput", result: { seat: "terminal-cli", outputLog: null } },
  ]);
  const respawn = await terminalCommand(root, {
    command: "respawn",
    input: JSON.stringify({ seat: "terminal-cli", argv: ["claude", "replacement; literal"] }),
  });
  expect(respawn.code).toBe(EXIT_CODE.ok);
  expect(respawn.replies).toEqual([
    {
      ok: true,
      command: "respawn",
      result: { seat: "terminal-cli", pid: expect.any(Number), episode: expect.stringMatching(SEAT_EPISODE) },
    },
  ]);
  const replacement = lastSpecOf(recording, "terminal-cli");
  expect(replacement.args).toEqual(["replacement; literal", "--name", "terminal-cli"]);
  expect((await daemon.host.write({ seat: "terminal-cli", bytes: "new\n" })).ok).toBe(true);
  expect(await Bun.file(path).text()).toBe(text);
});

test("channels retain an early signal through separate CLI connections", async () => {
  const daemon = await cleanups.startDaemon();
  const signaled = await terminalCommand(daemon.home.rootDir, {
    command: "signalChannel",
    input: JSON.stringify({ channel: "ready" }),
  });
  expect(signaled.replies).toEqual([
    { ok: true, command: "signalChannel", result: { channel: "ready", woken: 0 } },
  ]);
  const waited = await terminalCommand(daemon.home.rootDir, {
    command: "waitFor",
    input: JSON.stringify({ channel: "ready" }),
  });
  expect(waited.replies).toEqual([
    { ok: true, command: "waitFor", result: { channel: "ready", signaled: true } },
  ]);
});
