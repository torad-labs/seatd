import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { EXIT_CODE } from "../../cli/src/cli/exit-codes.policy.ts";
import { runSeatd } from "../../cli/src/cli/seatd-run.service.ts";
import { createCleanups } from "./_cleanups.ts";
import { createRecording, lastSpecOf, recordingLauncher, scriptOf } from "./_harness.ts";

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

// Terminal owners must be usable through the CLI without duplicating their protocol or exposing seat tokens.
test("spawn and respawn accept literal JSON arguments and options while keeping tokens private", async () => {
  const recording = createRecording();
  const daemon = await cleanups.startDaemon({
    launcher: recordingLauncher(recording, { scriptFor: scriptOf([]) }),
  });
  const spawn = await terminalCommand(daemon.home.rootDir, {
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
  const respawn = await terminalCommand(daemon.home.rootDir, {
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
  expect(lastSpecOf(recording, "terminal-cli").args).toEqual([
    "replacement; literal",
    "--name",
    "terminal-cli",
  ]);
});

test("logOutput controls the real output sink through CLI calls", async () => {
  const recording = createRecording();
  const text = "exact output\r\n";
  const daemon = await cleanups.startDaemon({
    launcher: recordingLauncher(recording, { scriptFor: scriptOf([text]) }),
  });
  const root = daemon.home.rootDir;
  const spawned = await terminalCommand(root, {
    command: "spawn",
    input: JSON.stringify({ seat: "logged-cli", provider: "claude" }),
  });
  expect(spawned.code).toBe(EXIT_CODE.ok);
  // Beside the root, never in it: the daemon writes no seat output into its own folder.
  const path = `${daemon.home.dir}/cli-output.log`;
  const logged = await terminalCommand(root, {
    command: "logOutput",
    input: JSON.stringify({ seat: "logged-cli", path }),
  });
  expect(logged.replies).toEqual([
    { ok: true, command: "logOutput", result: { seat: "logged-cli", outputLog: path } },
  ]);
  await daemon.host.write({ seat: "logged-cli", bytes: "next\n" });
  expect(await Bun.file(path).text()).toBe(text);
  const stopped = await terminalCommand(root, {
    command: "logOutput",
    input: JSON.stringify({ seat: "logged-cli" }),
  });
  expect(stopped.replies).toEqual([
    { ok: true, command: "logOutput", result: { seat: "logged-cli", outputLog: null } },
  ]);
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

test("malformed JSON and daemon refusals stay failures rather than successful empty results", async () => {
  const daemon = await cleanups.startDaemon();
  for (const input of ["{", "[]", "null"]) {
    const run = await terminalCommand(daemon.home.rootDir, { command: "spawn", input });
    expect(run.code).toBe(EXIT_CODE.usage);
    expect(run.replies).toEqual([expect.objectContaining({ ok: false, error: "USAGE" })]);
  }
  const refused = await terminalCommand(daemon.home.rootDir, {
    command: "respawn",
    input: JSON.stringify({ seat: "absent" }),
  });
  expect(refused.code).toBe(EXIT_CODE.unknown);
  expect(refused.replies).toEqual([expect.objectContaining({ ok: false, error: "UNKNOWN_SEAT" })]);
});
