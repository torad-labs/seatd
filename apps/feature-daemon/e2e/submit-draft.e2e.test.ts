import { afterEach, describe, expect, test } from "@seatd/host/_seated-tests";
import { createCleanups } from "./_cleanups.ts";
import {
  type BootedDaemon,
  type BootOptions,
  bootDaemon,
  createRecording,
  drive,
  makeHome,
  type Recording,
  recordingLauncher,
  refusalOf,
  scriptOf,
  unwrap,
} from "./_harness.ts";
import { CLEAR_SCREEN } from "./_terminal-codes.ts";

/*
 * `submitDraft` through the whole daemon: a real client, the dispatcher, the seat's input turn and the screen engine
 * reading the frame the sim program drew. Each write to a seat plays its program's next turn, so the recording shows
 * every key the verb pressed and the screen shows how many turns it caused.
 */

const NOT_CLEARED_TIMEOUT_MS = 10_000;
const CLAUDE_RULE_WIDTH = 40;
const CLAUDE_RULE = "─".repeat(CLAUDE_RULE_WIDTH);
const ENTER = "\r";
const DRAFT = "a draft someone left in the box";
const SECOND_TURN = "a second Enter reached the program";
const TRUST_DIALOG = `${CLEAR_SCREEN}Do you trust the files in this folder?\r\n\r\n❯ 1. Yes, proceed\r\n  2. No, exit\r\n`;

function claudeBox(text: string): string {
  return `${CLEAR_SCREEN}${CLAUDE_RULE}\r\n❯ ${text}\r\n${CLAUDE_RULE}\r\n`;
}

const cleanups = createCleanups();

afterEach(cleanups.runAll);

/** A daemon whose seats have drawn `screen` already, each write to one playing the next of `turns`. */
async function startOnScreen(
  screen: string,
  turns: readonly string[],
  options: Pick<BootOptions, "execPolicy"> = {},
): Promise<{ readonly daemon: BootedDaemon; readonly recording: Recording }> {
  const recording = createRecording();
  const daemon = await cleanups.startDaemon({
    ...options,
    launcher: recordingLauncher(recording, { scriptFor: scriptOf(turns, screen) }),
  });
  return { daemon, recording };
}

/** As `startOnScreen`, over a home that also has a `codex`, a program whose profile names no input box. */
async function startWithCodex(
  screen: string,
): Promise<{ readonly daemon: BootedDaemon; readonly recording: Recording }> {
  const home = await makeHome();
  cleanups.add(home.remove);
  await Bun.write(`${home.providerBinDir}/codex`, "");
  await Bun.spawn(["chmod", "755", `${home.providerBinDir}/codex`]).exited;
  const recording = createRecording();
  const daemon = await bootDaemon(home, {
    launcher: recordingLauncher(recording, { scriptFor: scriptOf([], screen) }),
  });
  cleanups.add(async () => {
    await daemon.stop();
  });
  return { daemon, recording };
}

describe("submit-draft end-to-end: Enter is pressed once", () => {
  test("a draft in the box is submitted with one Enter, and the program takes one turn", async () => {
    const { daemon, recording } = await startOnScreen(claudeBox(DRAFT), [
      claudeBox(""),
      claudeBox(SECOND_TURN),
    ]);
    unwrap(await daemon.host.spawn({ seat: "draft-a", provider: "claude" }));

    const reply = unwrap(await drive(daemon.root, daemon.host.submitDraft("draft-a")));

    expect(reply).toMatchObject({ outcome: "submitted", enterPresses: 1 });
    expect(reply.screenHash).toBeString();
    expect(recording.typedInto("draft-a")).toEqual([ENTER]);
    expect(unwrap(await daemon.host.readScreen("draft-a"))).toMatchObject({
      frame: expect.not.stringContaining(SECOND_TURN),
    });
    expect(unwrap(await daemon.host.readScreen("draft-a"))).toMatchObject({
      frame: expect.not.stringContaining(DRAFT),
    });
  });

  test(
    "a box that keeps its text is notCleared after one Enter, and no second Enter follows",
    async () => {
      const { daemon, recording } = await startOnScreen(claudeBox(DRAFT), [
        claudeBox(DRAFT),
        claudeBox(SECOND_TURN),
      ]);
      unwrap(await daemon.host.spawn({ seat: "draft-b", provider: "claude" }));

      const reply = unwrap(await drive(daemon.root, daemon.host.submitDraft("draft-b")));

      expect(reply).toMatchObject({ outcome: "notCleared", enterPresses: 1 });
      expect(recording.typedInto("draft-b")).toEqual([ENTER]);
      expect(unwrap(await daemon.host.readScreen("draft-b"))).toMatchObject({
        frame: expect.not.stringContaining(SECOND_TURN),
      });
    },
    NOT_CLEARED_TIMEOUT_MS,
  );
});

describe("submit-draft end-to-end: no key is pressed", () => {
  test("an empty box is noDraft", async () => {
    const { daemon, recording } = await startOnScreen(claudeBox(""), [claudeBox(SECOND_TURN)]);
    unwrap(await daemon.host.spawn({ seat: "draft-c", provider: "claude" }));

    const reply = unwrap(await drive(daemon.root, daemon.host.submitDraft("draft-c")));

    expect(reply).toMatchObject({ outcome: "noDraft", enterPresses: 0 });
    expect(recording.typedInto("draft-c")).toEqual([]);
  });

  test("a box showing only Claude's placeholder is noDraft, never a draft", async () => {
    const { daemon, recording } = await startOnScreen(claudeBox('Try "edit <filepath> to..."'), []);
    unwrap(await daemon.host.spawn({ seat: "draft-d", provider: "claude" }));

    const reply = unwrap(await drive(daemon.root, daemon.host.submitDraft("draft-d")));

    expect(reply).toMatchObject({ outcome: "noDraft", enterPresses: 0 });
    expect(recording.typedInto("draft-d")).toEqual([]);
  });

  test("a dialog with focus is dialog, and its choice is never answered", async () => {
    const { daemon, recording } = await startOnScreen(TRUST_DIALOG, [claudeBox(SECOND_TURN)]);
    unwrap(await daemon.host.spawn({ seat: "draft-e", provider: "claude" }));

    const reply = unwrap(await drive(daemon.root, daemon.host.submitDraft("draft-e")));

    expect(reply).toMatchObject({ outcome: "dialog", enterPresses: 0 });
    expect(recording.typedInto("draft-e")).toEqual([]);
  });

  test("a screen with no box drawn is inputHidden", async () => {
    const { daemon, recording } = await startOnScreen(`${CLEAR_SCREEN}Loading…\r\n`, []);
    unwrap(await daemon.host.spawn({ seat: "draft-f", provider: "claude" }));

    const reply = unwrap(await drive(daemon.root, daemon.host.submitDraft("draft-f")));

    expect(reply).toMatchObject({ outcome: "inputHidden", enterPresses: 0 });
    expect(recording.typedInto("draft-f")).toEqual([]);
  });
});

describe("submit-draft end-to-end: refused", () => {
  test("a program whose profile names no input box is BACKEND_DENIED and nothing is typed", async () => {
    const { daemon, recording } = await startWithCodex(claudeBox(DRAFT));
    unwrap(await daemon.host.spawn({ seat: "draft-codex", provider: "codex" }));

    const refused = refusalOf(await drive(daemon.root, daemon.host.submitDraft("draft-codex")));

    expect(refused.error).toBe("BACKEND_DENIED");
    expect(refused.reason).toContain("cannot read this program's input box");
    expect(recording.typedInto("draft-codex")).toEqual([]);
  });

  test("a login shell is BACKEND_DENIED, since Enter would run its command line", async () => {
    const { daemon, recording } = await startOnScreen(claudeBox(DRAFT), [], { execPolicy: "profiles" });
    unwrap(await daemon.host.spawn({ seat: "draft-shell", provider: "/bin/bash" }));

    const refused = refusalOf(await drive(daemon.root, daemon.host.submitDraft("draft-shell")));

    expect(refused.error).toBe("BACKEND_DENIED");
    expect(refused.reason).toContain("login shell");
    expect(recording.typedInto("draft-shell")).toEqual([]);
  });

  test("an unknown seat is UNKNOWN_SEAT", async () => {
    const daemon = await cleanups.startDaemon();

    const refused = refusalOf(await drive(daemon.root, daemon.host.submitDraft("ghost-seat")));

    expect(refused.error).toBe("UNKNOWN_SEAT");
  });
});
