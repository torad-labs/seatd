import { afterEach, describe, expect, test } from "@seatd/host/_seated-tests";
import type { SubmitDraftResult } from "@seatd/protocol/verb-submit-draft";
import type { ProcessSpec } from "#features/seats/seat-launcher.port.ts";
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
 * reading the frame the sim program drew. A look reports the box's text and its id, the first 16 hex digits of the
 * text's SHA-256, and presses nothing; a press given that id presses Enter once. Each write to a seat plays its
 * program's next turn, so the recording shows every key the verb pressed and the screen how many turns it caused.
 */

const NOT_CLEARED_TIMEOUT_MS = 10_000;
const CLAUDE_RULE_WIDTH = 40;
const CLAUDE_RULE = "─".repeat(CLAUDE_RULE_WIDTH);
const DRAFT_ID_DIGITS = 16;
const ENTER = "\r";
const DRAFT = "a draft someone left in the box";
const SECOND_TURN = "a second Enter reached the program";
const SCROLLED_RULE_LEAD = 8;
/** The last rows of a draft longer than Claude's box, as the box shows them once scrolled past its start. */
const SHOWN_ROWS = "the last rows\nof a long draft";
const SCROLLED_BOX = `${CLEAR_SCREEN}${"─".repeat(SCROLLED_RULE_LEAD)} ↑ 3 more ${CLAUDE_RULE}\r\n  the last rows\r\n  of a long draft\r\n${CLAUDE_RULE}\r\n`;
const TRUST_DIALOG = `${CLEAR_SCREEN}Do you trust the files in this folder?\r\n\r\n❯ 1. Yes, proceed\r\n  2. No, exit\r\n`;

function claudeBox(text: string): string {
  return `${CLEAR_SCREEN}${CLAUDE_RULE}\r\n❯ ${text}\r\n${CLAUDE_RULE}\r\n`;
}

/** The id the wire gives a draft whose text is `text`, computed here from SHA-256 so the test pins the contract. */
function idOf(text: string): string {
  return new Bun.CryptoHasher("sha256").update(text).digest("hex").slice(0, DRAFT_ID_DIGITS);
}

const cleanups = createCleanups();

afterEach(cleanups.runAll);

interface Started {
  readonly daemon: BootedDaemon;
  readonly recording: Recording;
}

/** A daemon whose seats have drawn `screen` already, each write to one playing the next of `turns`. */
async function startOnScreen(
  screen: string,
  turns: readonly string[],
  options: Pick<BootOptions, "execPolicy"> = {},
): Promise<Started> {
  const recording = createRecording();
  const daemon = await cleanups.startDaemon({
    ...options,
    launcher: recordingLauncher(recording, { scriptFor: scriptOf(turns, screen) }),
  });
  return { daemon, recording };
}

/** As `startOnScreen`, over a home that also has a `codex`, a program whose profile names no input box. */
async function startWithCodex(screen: string): Promise<Started> {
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

/** A seat whose box holds `/exit` and whose program ends on the first write, as Claude does on `/exit`. */
async function startExiting(): Promise<Started> {
  const recording = createRecording();
  const encode = (text: string): Uint8Array => new TextEncoder().encode(text);
  const daemon = await cleanups.startDaemon({
    launcher: recordingLauncher(recording, {
      scriptFor: () => ({
        start: encode(claudeBox("/exit")),
        turns: [{ output: encode("bye\r\n"), exitCode: 0 }],
      }),
    }),
  });
  return { daemon, recording };
}

function look(started: Started, seat: string): Promise<SubmitDraftResult> {
  return drive(started.daemon.root, started.daemon.host.submitDraft({ seat })).then(unwrap);
}

function press(started: Started, seat: string, draft: string): Promise<SubmitDraftResult> {
  return drive(started.daemon.root, started.daemon.host.submitDraft({ seat, draft })).then(unwrap);
}

describe("submit-draft end-to-end: a look, then a press on what it saw", () => {
  test("only the current SHA-256 id enters the visible draft, once, rejecting the text itself and stale ids", async () => {
    const started = await startOnScreen(claudeBox(DRAFT), [claudeBox(""), claudeBox(SECOND_TURN)]);

    const absent = refusalOf(
      await drive(started.daemon.root, started.daemon.host.submitDraft({ seat: "ghost-seat" })),
    );

    expect(absent.error).toBe("UNKNOWN_SEAT");

    unwrap(await started.daemon.host.spawn({ seat: "draft-a", provider: "claude" }));

    const seen = await look(started, "draft-a");
    expect(seen).toMatchObject({
      outcome: "draft",
      enterPresses: 0,
      draft: { id: idOf(DRAFT), text: DRAFT, isScrolledPastStart: false },
    });
    expect(started.recording.typedInto("draft-a")).toEqual([]);

    const refused = refusalOf(
      await drive(started.daemon.root, started.daemon.host.submitDraft({ seat: "draft-a", draft: DRAFT })),
    );

    expect(refused.error).toBe("MALFORMED");
    expect(started.recording.typedInto("draft-a")).toEqual([]);

    const stale = await press(started, "draft-a", idOf("a draft someone left"));

    expect(stale).toMatchObject({
      outcome: "draftChanged",
      enterPresses: 0,
      draft: { id: idOf(DRAFT), text: DRAFT, isScrolledPastStart: false },
    });
    expect(started.recording.typedInto("draft-a")).toEqual([]);

    const reply = await press(started, "draft-a", idOf(DRAFT));
    expect(reply).toMatchObject({ outcome: "submitted", enterPresses: 1 });
    expect(reply.screenHash).toBeString();
    expect(started.recording.typedInto("draft-a")).toEqual([ENTER]);
    expect(unwrap(await started.daemon.host.readScreen("draft-a"))).toMatchObject({
      frame: expect.not.stringContaining(SECOND_TURN),
    });
  });
});

describe("submit-draft end-to-end: after the one Enter", () => {
  test(
    "a box that keeps its text is notCleared after one Enter, and no second Enter follows",
    async () => {
      const started = await startOnScreen(claudeBox(DRAFT), [claudeBox(DRAFT), claudeBox(SECOND_TURN)]);
      unwrap(await started.daemon.host.spawn({ seat: "draft-c", provider: "claude" }));

      const reply = await press(started, "draft-c", idOf(DRAFT));

      expect(reply).toMatchObject({ outcome: "notCleared", enterPresses: 1 });
      expect(started.recording.typedInto("draft-c")).toEqual([ENTER]);
      expect(unwrap(await started.daemon.host.readScreen("draft-c"))).toMatchObject({
        frame: expect.not.stringContaining(SECOND_TURN),
      });
    },
    NOT_CLEARED_TIMEOUT_MS,
  );

  test("a /exit that ends the program is seatEnded with its one Enter, not an unknown seat", async () => {
    const started = await startExiting();
    unwrap(await started.daemon.host.spawn({ seat: "draft-exit", provider: "claude" }));

    const reply = await press(started, "draft-exit", idOf("/exit"));

    expect(reply).toMatchObject({ outcome: "seatEnded", enterPresses: 1 });
    expect(started.recording.typedInto("draft-exit")).toEqual([ENTER]);
  });
});

describe("submit-draft end-to-end: a box scrolled past its draft's start", () => {
  test("a look reports only the rows shown, says the box is scrolled past the draft's start, and presses nothing", async () => {
    const started = await startOnScreen(SCROLLED_BOX, [claudeBox(SECOND_TURN)]);
    unwrap(await started.daemon.host.spawn({ seat: "draft-scrolled", provider: "claude" }));

    expect(await look(started, "draft-scrolled")).toMatchObject({
      outcome: "draft",
      enterPresses: 0,
      draft: { id: idOf(SHOWN_ROWS), text: SHOWN_ROWS, isScrolledPastStart: true },
    });
    expect(started.recording.typedInto("draft-scrolled")).toEqual([]);
  });
});

describe("submit-draft end-to-end: no key is pressed", () => {
  test("look and press agree on why no draft is actionable and send no key", async () => {
    const cases = [
      ["empty", claudeBox(""), "noDraft"],
      ["placeholder", claudeBox('Try "edit <filepath> to..."'), "noDraft"],
      ["trust", TRUST_DIALOG, "dialog"],
      ["loading", `${CLEAR_SCREEN}Loading…\r\n`, "inputHidden"],
    ] as const;
    const screens = new Map<string, string>(cases.map(([seat, screen]) => [seat, screen]));
    const recording = createRecording();
    const daemon = await cleanups.startDaemon({
      launcher: recordingLauncher(recording, {
        scriptFor: (spec: ProcessSpec) =>
          scriptOf([claudeBox(SECOND_TURN)], screens.get(spec.owner.seat))(spec),
      }),
    });
    const started = { daemon, recording };
    for (const [seat, , outcome] of cases) {
      unwrap(await daemon.host.spawn({ seat, provider: "claude" }));
      const expected = { outcome, enterPresses: 0 };
      expect(await look(started, seat), seat).toMatchObject(expected);
      expect(await press(started, seat, idOf(DRAFT)), seat).toMatchObject(expected);
      expect(recording.typedInto(seat), seat).toEqual([]);
    }
  });
});

describe("submit-draft end-to-end: refused", () => {
  test("a program whose profile names no input box is BACKEND_DENIED and nothing is typed", async () => {
    const { daemon, recording } = await startWithCodex(claudeBox(DRAFT));
    unwrap(await daemon.host.spawn({ seat: "draft-codex", provider: "codex" }));

    const refused = refusalOf(
      await drive(daemon.root, daemon.host.submitDraft({ seat: "draft-codex", draft: idOf(DRAFT) })),
    );

    expect(refused.error).toBe("BACKEND_DENIED");
    expect(refused.reason).toContain("cannot read this program's input box");
    expect(recording.typedInto("draft-codex")).toEqual([]);
  });

  test("a login shell is BACKEND_DENIED, since Enter would run its command line", async () => {
    const { daemon, recording } = await startOnScreen(claudeBox(DRAFT), [], { execPolicy: "profiles" });
    unwrap(await daemon.host.spawn({ seat: "draft-shell", provider: "/bin/bash" }));

    const refused = refusalOf(await drive(daemon.root, daemon.host.submitDraft({ seat: "draft-shell" })));

    expect(refused.error).toBe("BACKEND_DENIED");
    expect(refused.reason).toContain("login shell");
    expect(recording.typedInto("draft-shell")).toEqual([]);
  });
});
