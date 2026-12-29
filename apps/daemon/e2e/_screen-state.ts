import { readSpawnResult } from "@seatd/protocol/verb-results-spawn";
import { readScreenStateResult, type ScreenStateArguments } from "@seatd/protocol/verb-screen-state";
import type { createCleanups } from "./_cleanups.ts";
import { type CliOptions, jsonOf, seatdAt } from "./_cli.ts";
import {
  type BootedDaemon,
  bootDaemon,
  type DaemonHome,
  makeHome,
  recordingLauncher,
  unwrap,
} from "./_harness.ts";
import { createRecording, type Recording } from "./_recorded-process.ts";
import { CLEAR_SCREEN } from "./_terminal-codes.ts";

const CORPUS = new URL("../../../fixtures/screen-state/codex-0.169.0/", import.meta.url);
export const CAPTURED_STATES = [
  ["initial", "prompt"],
  ["completed", "prompt"],
  ["working", "working"],
  ["question", "question"],
  ["approval", "approval"],
  ["menu", "menu"],
  ["typed", "unknown"],
  ["typed-placeholder", "unknown"],
] as const;

/** Each capture with an active heading, and the words the heading starts with. */
export const ACTIVE_HEADINGS = [
  ["working", "• Working"],
  ["question", "  Question"],
  ["approval", "  Would"],
  ["menu", "  Select"],
] as const;

export function frame(name: string, extension = "ansi"): Promise<string> {
  return Bun.file(new URL(`${name}.${extension}`, CORPUS)).text();
}

/** The actual CLI entry on its own socket connection, not an internal classifier test. */
export async function stateOf(
  daemon: BootedDaemon,
  source: readonly string[],
  options: CliOptions = {},
): Promise<string> {
  const run = await seatdAt(daemon.home.rootDir, ["screenState", ...source, "--json"], options);
  const reply = jsonOf(run);
  const state = reply.result?.state;
  if (
    run.exitCode !== 0 ||
    reply.ok !== true ||
    reply.command !== "screenState" ||
    typeof state !== "string"
  ) {
    throw new Error(`screenState did not return a successful verdict: ${run.stdout} ${run.stderr}`);
  }
  return state;
}

export async function screenStateScene(
  cleanups: ReturnType<typeof createCleanups>,
  suppliedFrames?: readonly string[],
): Promise<{
  readonly home: DaemonHome;
  readonly daemon: BootedDaemon;
  readonly recording: Recording;
}> {
  const home = await makeHome();
  cleanups.add(home.remove);
  await Bun.write(`${home.providerBinDir}/codex`, "");
  await Bun.spawn(["chmod", "755", `${home.providerBinDir}/codex`]).exited;
  const recording = createRecording();
  const frames = suppliedFrames ?? (await Promise.all(CAPTURED_STATES.map(([name]) => frame(name))));
  const turns = frames.map((text) => ({
    output: new TextEncoder().encode(CLEAR_SCREEN + text.replaceAll("\n", "\r\n")),
    exitCode: undefined,
  }));
  const daemon = await bootDaemon(home, {
    launcher: recordingLauncher(recording, { firstPid: 938_000_000, scriptFor: () => ({ turns }) }),
  });
  cleanups.add(async () => {
    await daemon.stop();
  });
  return { home, daemon, recording };
}

export async function spawnFixture(daemon: BootedDaemon): Promise<void> {
  unwrap(
    await daemon.host.call("spawn", {
      args: { seat: "fixture", provider: "codex", cols: 100, rows: 36 },
      read: readSpawnResult,
    }),
  );
}

/**
 * The verdict of the daemon's public screenState verb, asked on the test's own connection: the call `seatd
 * screenState` makes, for a property that asks hundreds of times and needs no CLI process for each. `stateOf` keeps
 * the CLI's own path covered.
 */
export async function verdictOf(daemon: BootedDaemon, args: ScreenStateArguments): Promise<string> {
  return unwrap(await daemon.host.call("screenState", { args, read: readScreenStateResult })).state;
}

export async function paint(daemon: BootedDaemon): Promise<void> {
  unwrap(await daemon.host.write({ seat: "fixture", bytes: "fixture repaint" }));
}
