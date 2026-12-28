import { expect, test } from "bun:test";
import type { InboxAnswer } from "@seatd/protocol/inbox";
import { type Asked, runCli, withInbox } from "./_inbox-cli.ts";

/*
 * What the sender of an inbox message is told, by the receipt the send ends on. `uncertain` means seatd handed the
 * message over and cannot tell whether the seat's program read it: seatd does not hand it again by itself, so the
 * sender gets one sentence, the words back, the one command that sends them again under a new id, and exit 6. A
 * message that entered or settled is said as it always was, exit 0. One that is only accepted names the command
 * that shows how it ended, and is never called delivered or read.
 */

const MAYBE_UNREAD_EXIT = 6;
const TEXT = "Ship it now";
/** Words a shell and an option parser would both misread: a leading dash, a quote and a second line. */
const HARD_WORDS = "--now it's\nline two";
/** A word that would say more than `accepted` means. */
const SAYS_IT_ARRIVED = /delivered|\bread\b/u;
/** `seatd --root <root>`, the words an argv starts with and `runCli` gives itself. */
const ROOT_WORDS = 3;

/** Every reason the daemon ends a message `uncertain` by, with what is true for it and when sending again can work. */
const UNCERTAIN: readonly {
  readonly reason: string;
  readonly detail?: string;
  readonly why: string;
  readonly lead: string;
}[] = [
  {
    reason: "write-unconfirmed",
    detail: "the turn was stopped before agy read it",
    why: "seatd handed it to builder's program and saw no sign that the program read it (the turn was stopped before agy read it).",
    lead: "To send it again under a new id:",
  },
  {
    reason: "write-unconfirmed",
    why: "seatd handed it to builder's program and saw no sign that the program read it.",
    lead: "To send it again under a new id:",
  },
  {
    reason: "seat-gone",
    why: "builder ended while seatd was entering it.",
    lead: "To send it again under a new id, once a seat named builder runs:",
  },
  {
    reason: "no-input-box",
    why: "builder stopped taking turns while seatd was entering it.",
    lead: "To send it again under a new id, once builder takes turns:",
  },
  {
    reason: "terminal-input-refused",
    why: "builder's terminal stopped taking keys while seatd typed it, so part of it may be in the input box.",
    lead: "To send it again under a new id:",
  },
  {
    reason: "box-changed-after-enter",
    why: "seatd pressed Enter on it in builder and could not read the input box afterwards.",
    lead: "To send it again under a new id:",
  },
  {
    reason: "entry-error",
    detail: "the profile was removed",
    why: "seatd raised an error after it began typing it into builder (the profile was removed).",
    lead: "To send it again under a new id:",
  },
  {
    reason: "a-reason-of-a-later-daemon",
    why: "seatd cannot tell whether it went in (a-reason-of-a-later-daemon).",
    lead: "To send it again under a new id:",
  },
];

/** A message that was accepted and entered into, then ended as `last` says. */
function endingOn(last: (asked: Asked) => InboxAnswer): (asked: Asked) => readonly InboxAnswer[] {
  return (asked: Asked): readonly InboxAnswer[] => [
    { id: asked.id, receipt: "accepted", ahead: 0, from: asked.from },
    { id: asked.id, receipt: "entering" },
    last(asked),
  ];
}

function uncertain(reason: string, detail?: string): (asked: Asked) => readonly InboxAnswer[] {
  return endingOn((asked) => ({ id: asked.id, receipt: "uncertain", reason, detail }));
}

test("every uncertain reason gives the sentence, the words, the command that sends them again, and exit 6", async () => {
  for (const { reason, detail, why, lead } of UNCERTAIN) {
    await withInbox({ seat: "builder", answers: uncertain(reason, detail) }, async ({ root }) => {
      const ran = await runCli(root, ["inbox", "send", "builder", "--id", "m-1", "--wait", TEXT]);
      expect(ran.code).toBe(MAYBE_UNREAD_EXIT);
      expect(ran.out).toEqual([]);
      expect(ran.err[0]).toEndWith(" builder may not have read message m-1");
      // The command carries the send as it was asked for and no id: the message it sends is a new one.
      expect(ran.err.slice(1)).toEqual([
        `  ${why}`,
        "  The message:",
        `    ${TEXT}`,
        `  ${lead}`,
        `    seatd --root ${root} inbox send --wait -- builder '${TEXT}'`,
      ]);
    });
  }
});

test("a message that entered or settled is said as before, and one only accepted names how to see its end", async () => {
  const entered = endingOn((asked) => ({ id: asked.id, receipt: "entered", seatWasIdle: true }));
  await withInbox({ seat: "builder", answers: entered }, async ({ root }) => {
    const waited = await runCli(root, ["inbox", "send", "builder", "--id", "m-1", "--wait", TEXT]);
    expect(waited.code).toBe(0);
    expect(waited.err).toEqual([]);
    expect(waited.out).toHaveLength(1);
    expect(waited.out[0]).toEndWith(" builder entered (m-1)");

    // Without --wait the send returns at `accepted`, which is not read.
    const accepted = await runCli(root, ["inbox", "send", "builder", "--id", "m-2", TEXT]);
    expect(accepted.code).toBe(0);
    expect(accepted.err).toEqual([]);
    expect(accepted.out[0]).toEndWith(" builder accepted (m-2)");
    expect(accepted.out.slice(1)).toEqual([
      `  To see how it ended: seatd --root ${root} inbox status builder m-2`,
    ]);
    expect(accepted.out.join("\n")).not.toMatch(SAYS_IT_ARRIVED);
  });
  const settled = (asked: Asked): readonly InboxAnswer[] => [
    { id: asked.id, receipt: "accepted", ahead: 0, from: asked.from },
    { id: asked.id, receipt: "settled" },
  ];
  await withInbox({ seat: "builder", answers: settled }, async ({ root }) => {
    const ran = await runCli(root, ["inbox", "send", "builder", "--id", "m-3", "--wait", TEXT]);
    expect(ran.code).toBe(0);
    expect(ran.err).toEqual([]);
    expect(ran.out).toHaveLength(1);
    expect(ran.out[0]).toEndWith(" builder settled (m-3)");
  });
});

test("--json carries the receipt, reason, id, text and the argv that sends it again; accepted carries the status argv", async () => {
  const answers = uncertain("write-unconfirmed", "the turn was stopped before agy read it");
  await withInbox({ seat: "builder", answers }, async ({ root }) => {
    const send = ["--json", "inbox", "send", "--from", "ci", "--program", "builder", "--id", "m-1"];
    const ran = await runCli(root, [...send, "--wait", TEXT]);
    const resend = ["seatd", "--root", root, "--json", "inbox", "send"];
    resend.push("--from", "ci", "--program", "--wait", "--", "builder", TEXT);
    expect(ran.code).toBe(MAYBE_UNREAD_EXIT);
    expect(ran.err).toEqual([]);
    expect(ran.out).toHaveLength(1);
    expect(JSON.parse(ran.out[0] ?? "{}")).toEqual({
      ok: false,
      command: "inbox",
      action: "send",
      error: "UNCERTAIN",
      reason: "write-unconfirmed",
      hint: `To send it again under a new id: seatd --root ${root} --json inbox send --from ci --program --wait -- builder '${TEXT}'`,
      result: {
        seat: "builder",
        id: "m-1",
        receipt: "uncertain",
        reason: "write-unconfirmed",
        detail: "the turn was stopped before agy read it",
        text: TEXT,
        resend,
      },
    });

    const accepted = await runCli(root, ["--json", "inbox", "send", "builder", "--id", "m-2", TEXT]);
    expect(accepted.code).toBe(0);
    expect(JSON.parse(accepted.out[0] ?? "{}")).toEqual({
      ok: true,
      command: "inbox",
      action: "send",
      result: {
        seat: "builder",
        id: "m-2",
        receipt: "accepted",
        ahead: 0,
        holds: [],
        status: ["seatd", "--root", root, "--json", "inbox", "status", "builder", "m-2"],
      },
    });
  });
});

test("a script that runs the argv it was given sends the same words under a new id", async () => {
  let sends = 0;
  const answers = (asked: Asked): readonly InboxAnswer[] => {
    sends += 1;
    if (sends === 1) {
      return uncertain("write-unconfirmed")(asked);
    }
    return endingOn(({ id }) => ({ id, receipt: "entered", seatWasIdle: true }))(asked);
  };
  await withInbox({ seat: "builder", answers }, async ({ root, asked }) => {
    const send = ["--json", "inbox", "send", "--id", "m-1", "--wait", "--", "builder", HARD_WORDS];
    const first = await runCli(root, send);
    expect(first.code).toBe(MAYBE_UNREAD_EXIT);
    const { resend } = JSON.parse(first.out[0] ?? "{}").result;
    const again = await runCli(root, resend.slice(ROOT_WORDS));
    expect(again.code).toBe(0);
    expect(asked.map((message) => message.text)).toEqual([HARD_WORDS, HARD_WORDS]);
    expect(asked[0]?.id).toBe("m-1");
    expect(asked[1]?.id).not.toBe("m-1");
  });
});

test("a person is shown each line of the words, and a command whose quoted text keeps its lines", async () => {
  await withInbox({ seat: "builder", answers: uncertain("write-unconfirmed") }, async ({ root }) => {
    const ran = await runCli(root, ["inbox", "send", "--wait", "--id", "m-1", "--", "builder", HARD_WORDS]);
    expect(ran.code).toBe(MAYBE_UNREAD_EXIT);
    expect(ran.err.slice(2)).toEqual([
      "  The message:",
      "    --now it's",
      "    line two",
      "  To send it again under a new id:",
      `    seatd --root ${root} inbox send --wait -- builder '--now it'\\''s`,
      "line two'",
    ]);
  });
});
