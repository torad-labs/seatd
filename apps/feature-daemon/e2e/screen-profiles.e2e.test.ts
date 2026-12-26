import { afterEach, describe, expect, test } from "@seatd/host/_seated-tests";
import { DRAFT_WAIT_WINDOW_MS, SCREEN_HOLDS_TEXT } from "#features/messaging/delivery.policy.ts";
import { awaitDelivery, awaitHold, awaitSeatGone } from "./_awaits.ts";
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
  scriptOf,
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
const FIRST_SIM_PID = 940_000_000;
const TERMINAL_STATES = ["confirmed", "unverifiable", "failed"];
const DELIVERY_TEST_TIMEOUT_MS = 60_000;
/** Longer than any window a message to a seat fails after. */
const PAST_EVERY_WINDOW_MS: number = 10 * DRAFT_WAIT_WINDOW_MS;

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

/**
 * Boots a daemon whose seats each play `screens`, one for each write, from their first. With `start`, each has
 * drawn that screen already when it comes up.
 */
async function bootPlaying(
  home: DaemonHome,
  options: {
    readonly screens: readonly string[];
    readonly start?: string;
    readonly harnessProfiles?: string;
  },
): Promise<{ readonly daemon: BootedDaemon; readonly recording: Recording }> {
  const recording = createRecording();
  const daemon = await bootDaemon(home, {
    launcher: recordingLauncher(recording, {
      scriptFor: scriptOf(options.screens, options.start),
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
  /** The seat is up with its box empty, the paste shows in it, and Enter empties it again. */
  const BoxedSubmit = [boxedScreen("hello seat"), EMPTY_BOX];

  test("each generation submits only through its own profile's reading of the same dim placeholder", async () => {
    const home = await homeWithAgents();
    const { daemon, recording } = await bootPlaying(home, { screens: BoxedSubmit, start: EMPTY_BOX });
    const name = "builder-a";
    const text = "hello seat";
    // Only the box profile ignores the surrounding banner and status. Measure the actual input
    // added by each generation so a paste to the wrong program cannot pass on its receipt alone.
    const generations = ["claude", "codex", "claude"];
    const results: (SubmitOutcome & { provider: string; copies: number })[] = [];
    for (const provider of generations) {
      const before = recording.typedInto(name).length;
      const receipt = await submitThrough(daemon, { name, provider, text });
      const input = recording.typedInto(name).slice(before).join("");
      results.push({ provider, ...receipt, copies: input.split(text).length - 1 });
    }
    expect(results).toEqual([
      { provider: "claude", isSubmitted: true, attempts: 1, copies: 1 },
      { provider: "codex", isSubmitted: false, attempts: 0, copies: 0 },
      { provider: "claude", isSubmitted: true, attempts: 1, copies: 1 },
    ]);
  });
});

describe("messaging holds a paste for the dialogs of the harness a seat runs", () => {
  test(
    "a codex seat showing a trust dialog is never pasted into, and the message waits and says so",
    async () => {
      const home = await homeWithAgents();
      const { daemon, recording } = await bootPlaying(home, { screens: [TRUST_DIALOG] });
      unwrap(await daemon.host.declare({ seat: "codex-a", provider: "codex", workDir: home.rootDir }));
      unwrap(await daemon.host.start({ seat: "codex-a" }));
      // The sim plays startup output on an explicit test input; starts themselves type no wake.
      unwrap(await daemon.host.write({ seat: "codex-a", bytes: "render fixture" }));
      const beforeMessage = recording.typedInto("codex-a").slice();

      const queued = unwrap(await daemon.host.sendMessage({ seat: "codex-a", text: "hello" }));
      await awaitHold(daemon, queued.messageId, { waitsFor: "modal-held" });
      daemon.root.clock.advance(PAST_EVERY_WINDOW_MS);
      const waiting = await awaitHold(daemon, queued.messageId, { waitsFor: "modal-held" });

      expect(TERMINAL_STATES).not.toContain(waiting.state);
      expect(recording.typedInto("codex-a")).toEqual(beforeMessage);
    },
    DELIVERY_TEST_TIMEOUT_MS,
  );

  test(
    "a seat whose profile names no dialogs is not held for one: its whole frame is its input, so the dialog's words fail the row as a screen that holds text, and nothing is typed",
    async () => {
      const home = await homeWithAgents();
      const { daemon, recording } = await bootPlaying(home, {
        screens: [TRUST_DIALOG],
        harnessProfiles: JSON.stringify([{ provider: "quill", executable: "quill" }]),
      });
      unwrap(await daemon.host.declare({ seat: "quill-a", provider: "quill", workDir: home.rootDir }));
      unwrap(await daemon.host.start({ seat: "quill-a" }));
      unwrap(await daemon.host.write({ seat: "quill-a", bytes: "render fixture" }));
      const beforeMessage = recording.typedInto("quill-a").slice();

      const queued = unwrap(await daemon.host.sendMessage({ seat: "quill-a", text: "hello" }));
      const ended = await awaitDelivery(daemon, queued.messageId, { states: TERMINAL_STATES });

      expect(ended.state).toBe("failed");
      expect(ended.failureReason).toBe(SCREEN_HOLDS_TEXT);
      expect(ended.failureKind).toBe("screen-holds-text");
      expect(recording.typedInto("quill-a")).toEqual(beforeMessage);
    },
    DELIVERY_TEST_TIMEOUT_MS,
  );
});

describe("a message to a claude seat whose input box holds text", () => {
  test(
    "on an unstyled screen, waits on what may be a suggestion or a draft and sends no key",
    async () => {
      const home = await homeWithAgents();
      const { daemon, recording } = await bootPlaying(home, {
        screens: [],
        start: boxedScreen("Say hello again."),
      });
      unwrap(await daemon.host.declare({ seat: "claude-a", provider: "claude", workDir: home.rootDir }));
      unwrap(await daemon.host.start({ seat: "claude-a" }));
      const beforeMessage = recording.typedInto("claude-a").slice();

      const queued = unwrap(await daemon.host.sendMessage({ seat: "claude-a", text: "hello" }));
      await awaitHold(daemon, queued.messageId, { waitsFor: "draft-in-input" });
      daemon.root.clock.advance(PAST_EVERY_WINDOW_MS);
      const waiting = await awaitHold(daemon, queued.messageId, { waitsFor: "draft-in-input" });

      expect(TERMINAL_STATES).not.toContain(waiting.state);
      expect(waiting.route).toBe("terminal");
      expect(recording.typedInto("claude-a")).toEqual(beforeMessage);
    },
    DELIVERY_TEST_TIMEOUT_MS,
  );

  test(
    "on a styled screen, waits on the draft in the box, with no key sent to the seat",
    async () => {
      const home = await homeWithAgents();
      const { daemon, recording } = await bootPlaying(home, {
        screens: [],
        start: `${CLEAR_SCREEN}\u001b[36mClaude Code v2.1.302\u001b[0m\r\n${RULE}\r\n❯ a draft someone left\r\n${RULE}\r\n  ? for shortcuts`,
      });
      unwrap(await daemon.host.declare({ seat: "claude-a", provider: "claude", workDir: home.rootDir }));
      unwrap(await daemon.host.start({ seat: "claude-a" }));
      const beforeMessage = recording.typedInto("claude-a").slice();

      const queued = unwrap(await daemon.host.sendMessage({ seat: "claude-a", text: "hello" }));
      await awaitHold(daemon, queued.messageId, { waitsFor: "draft-in-input" });
      daemon.root.clock.advance(PAST_EVERY_WINDOW_MS);
      const waiting = await awaitHold(daemon, queued.messageId, { waitsFor: "draft-in-input" });

      expect(TERMINAL_STATES).not.toContain(waiting.state);
      expect(waiting.route).toBe("terminal");
      expect(recording.typedInto("claude-a")).toEqual(beforeMessage);
    },
    DELIVERY_TEST_TIMEOUT_MS,
  );
});
