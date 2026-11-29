import { afterEach, describe, expect, test } from "@seatd/host/_seated-tests";
import { awaitDelivery, awaitSeatGone } from "./_awaits.ts";
import { createCleanups } from "./_cleanups.ts";
import {
  type BootedDaemon,
  bootDaemon,
  createRecording,
  type DaemonHome,
  drive,
  makeHome,
  type Recording,
  recordingLauncher,
  unwrap,
} from "./_harness.ts";
import { CLEAR_SCREEN } from "./_terminal-codes.ts";

/**
 * Each seat's screen is read as the harness its executable is (16-provider-profiles.md section 4),
 * through the real root, socket and screen engine. Only the PTY is a fake: a sim seat plays one
 * scripted screen for each write a caller makes, and a recording launcher keeps what was typed.
 *
 * The same screens are shown to seats of different harnesses: Claude Code's input box with a banner
 * above it and a status row under it, and a trust dialog. Claude Code's profile reads the box, Codex's
 * reads the whole frame, and a configured profile with no dialogs holds no paste for one.
 */

const INPUT_BOX_WIDTH = 40;
const RULE = "─".repeat(INPUT_BOX_WIDTH);
const PLACEHOLDER = 'Try "edit <filepath> to..."';
const FIRST_SIM_PID = 940_000;
const TERMINAL_STATES = ["confirmed", "unverifiable", "failed"];
const DELIVERY_TEST_TIMEOUT_MS = 60_000;

interface SubmitOutcome {
  readonly isSubmitted: boolean;
  readonly attempts: number;
}

/** Claude Code's screen around its input box, the box holding `body`. */
function boxedScreen(body: string): string {
  return `${CLEAR_SCREEN}Claude Code v2.1.302\r\n${RULE}\r\n❯ ${body}\r\n${RULE}\r\n  ? for shortcuts`;
}

/** The empty box, its placeholder drawn dim as Claude Code draws it. */
const EMPTY_BOX = boxedScreen(`\u001b[2m${PLACEHOLDER}\u001b[22m`);
/** A trust dialog on the screen's last lines, which Enter would answer instead of submitting. */
const TRUST_DIALOG = `${CLEAR_SCREEN}Do you trust the files in this folder?\r\n\r\n❯ 1. Yes, proceed\r\n  2. No, exit`;

const cleanups = createCleanups();

afterEach(cleanups.runAll);

/** A daemon home whose provider folder also holds the agents these tests run besides claude. */
async function homeWithAgents(): Promise<DaemonHome> {
  const home = await makeHome();
  cleanups.add(home.remove);
  await Bun.write(`${home.providerBinDir}/codex`, "");
  await Bun.write(`${home.providerBinDir}/quill`, "");
  await Bun.spawn(["chmod", "755", `${home.providerBinDir}/codex`, `${home.providerBinDir}/quill`]).exited;
  return home;
}

/** The boot option that carries the profiles, or none when a test configures none. */
function harnessProfilesOption(harnessProfiles: string | undefined): { readonly harnessProfiles?: string } {
  if (harnessProfiles === undefined) {
    return {};
  }
  return { harnessProfiles };
}

/** Boots a daemon whose seats each play `screens`, one for each write, from their first. */
async function bootPlaying(
  home: DaemonHome,
  options: { readonly screens: readonly string[]; readonly harnessProfiles?: string },
): Promise<{ readonly daemon: BootedDaemon; readonly recording: Recording }> {
  const recording = createRecording();
  const turns = options.screens.map((screen) => ({
    output: new TextEncoder().encode(screen),
    exitCode: undefined,
  }));
  const daemon = await bootDaemon(home, {
    launcher: recordingLauncher(recording, {
      scriptFor: () => ({ turns }),
      firstPid: FIRST_SIM_PID,
    }),
    ...harnessProfilesOption(options.harnessProfiles),
  });
  cleanups.add(async () => {
    await daemon.stop();
  });
  return { daemon, recording };
}

/** Spawns the seat as the provider, submits `text` to it, and kills it once the submit answers. */
async function submitThrough(
  daemon: BootedDaemon,
  seat: { readonly name: string; readonly provider: string; readonly text: string },
): Promise<SubmitOutcome> {
  unwrap(await daemon.host.spawn({ seat: seat.name, provider: seat.provider }));
  const receipt = unwrap(await drive(daemon.root, daemon.host.submit({ seat: seat.name, text: seat.text })));
  unwrap(await drive(daemon.root, daemon.host.kill(seat.name)));
  await awaitSeatGone(daemon, seat.name, { what: `${seat.name} gone` });
  return { isSubmitted: receipt.isSubmitted, attempts: receipt.attempts };
}

describe("submit reads the input box of the harness a seat runs", () => {
  /** The clear empties the box, the paste shows in it, and Enter empties it again. */
  const BoxedSubmit = [EMPTY_BOX, boxedScreen("hello seat"), EMPTY_BOX];

  test("a claude seat submits through its box: the dim placeholder reads empty, the banner and status are not input", async () => {
    const home = await homeWithAgents();
    const { daemon, recording } = await bootPlaying(home, { screens: BoxedSubmit });

    const submitted = await submitThrough(daemon, {
      name: "claude-a",
      provider: "claude",
      text: "hello seat",
    });

    expect(submitted).toEqual({ isSubmitted: true, attempts: 1 });
    expect(recording.typedInto("claude-a").join("")).toContain("hello seat");
  });

  test("a codex seat reads its whole frame, so the same screens never read empty and nothing is pasted", async () => {
    const home = await homeWithAgents();
    const { daemon, recording } = await bootPlaying(home, { screens: BoxedSubmit });

    const submitted = await submitThrough(daemon, { name: "codex-a", provider: "codex", text: "hello seat" });

    expect(submitted).toEqual({ isSubmitted: false, attempts: 0 });
    expect(recording.typedInto("codex-a").join("")).not.toContain("hello seat");
  });

  test("each generation of a seat is read as the harness it runs, never as the one before it", async () => {
    const home = await homeWithAgents();
    const { daemon } = await bootPlaying(home, { screens: BoxedSubmit });
    const generations = ["claude", "codex", "claude"];

    const outcomes: SubmitOutcome[] = [];
    for (const provider of generations) {
      outcomes.push(await submitThrough(daemon, { name: "builder-a", provider, text: "hello seat" }));
    }

    expect(outcomes).toEqual([
      { isSubmitted: true, attempts: 1 },
      { isSubmitted: false, attempts: 0 },
      { isSubmitted: true, attempts: 1 },
    ]);
  });
});

describe("messaging holds a paste for the dialogs of the harness a seat runs", () => {
  test(
    "a codex seat showing a trust dialog is never pasted into, and the message gives up held",
    async () => {
      const home = await homeWithAgents();
      const { daemon, recording } = await bootPlaying(home, { screens: [TRUST_DIALOG] });
      unwrap(await daemon.host.declare({ seat: "codex-a", provider: "codex", workDir: home.rootDir }));
      unwrap(await daemon.host.start({ seat: "codex-a" }));
      // The sim plays startup output on an explicit test input; starts themselves type no wake.
      unwrap(await daemon.host.write({ seat: "codex-a", bytes: "render fixture" }));
      const beforeMessage = recording.typedInto("codex-a").slice();

      const queued = unwrap(await daemon.host.sendMessage({ seat: "codex-a", text: "hello" }));
      const ended = await awaitDelivery(daemon, queued.messageId, { states: TERMINAL_STATES });

      expect(ended.state).toBe("failed");
      expect(ended.failureReason).toBe("modal-held");
      expect(recording.typedInto("codex-a")).toEqual(beforeMessage);
    },
    DELIVERY_TEST_TIMEOUT_MS,
  );

  test(
    "a seat whose profile names no dialogs is pasted into over the same screen",
    async () => {
      const home = await homeWithAgents();
      const { daemon, recording } = await bootPlaying(home, {
        screens: [TRUST_DIALOG, CLEAR_SCREEN, "host: hello", CLEAR_SCREEN],
        harnessProfiles: JSON.stringify([{ provider: "quill", executable: "quill" }]),
      });
      unwrap(await daemon.host.declare({ seat: "quill-a", provider: "quill", workDir: home.rootDir }));
      unwrap(await daemon.host.start({ seat: "quill-a" }));
      unwrap(await daemon.host.write({ seat: "quill-a", bytes: "render fixture" }));

      const queued = unwrap(await daemon.host.sendMessage({ seat: "quill-a", text: "hello" }));
      const ended = await awaitDelivery(daemon, queued.messageId, { states: TERMINAL_STATES });

      // Pasted and entered once. A profile that names no transcripts leaves nothing to confirm it in.
      expect(ended.state).toBe("unverifiable");
      expect(ended.attempts).toBe(1);
      expect(recording.typedInto("quill-a").join("")).toContain("host: hello");
    },
    DELIVERY_TEST_TIMEOUT_MS,
  );
});
