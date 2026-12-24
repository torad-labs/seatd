import { describe, expect, test } from "bun:test";
import { EXIT_CODE } from "../cli/exit-codes.policy.ts";
import { helpBlock } from "../cli/help-pages.policy.ts";
import { PLAIN_LOOK } from "../style/look.policy.ts";
import { plainText } from "../style/paint.policy.ts";
import { answered, ID_DIGITS, runSubmitDraft, SEEN, WIRE_SEEN } from "./_submit-draft-cli.ts";

/*
 * `seatd submit-draft` against a real client over a real unix socket, the daemon a stand-in that answers the
 * handshake and `submitDraft`. A look exits 0 with the draft it found; a press exits 0 only when the draft was
 * submitted; every other outcome exits 5 with the daemon's answer under --json; an unknown seat exits 3, a refusal
 * 4, and a daemon without the capability is asked nothing.
 */

const UNKNOWN_SEAT_CODE = /\b3\b.*unknown seat/u;
const NOT_SUBMITTED_CODE = /\b5\b.*not submitted/u;
const WHITESPACE_RUN = /\s+/gu;

test("a JSON look names the draft without pressing anything; submitting that id presses Enter once", async () => {
  const look = await runSubmitDraft(["agent", "--json"], { reply: answered("draft", 0, WIRE_SEEN) });
  expect(look.code).toBe(EXIT_CODE.ok);
  expect(look.asked).toEqual([{ verb: "submitDraft", args: { seat: "agent" } }]);
  expect(look.out.map((line) => JSON.parse(line))).toEqual([
    {
      ok: true,
      command: "submitDraft",
      result: { seat: "agent", outcome: "draft", enterPresses: 0, screenHash: "1f", draft: WIRE_SEEN },
    },
  ]);
  const { id } = JSON.parse(look.out.join("")).result.draft;
  const ran = await runSubmitDraft(["agent", "--draft", id, "--json"], {
    reply: answered("submitted", 1),
  });
  expect(ran.code).toBe(EXIT_CODE.ok);
  expect(ran.asked).toEqual([{ verb: "submitDraft", args: { seat: "agent", draft: SEEN.id } }]);
  expect(JSON.parse(ran.out.join(""))).toEqual({
    ok: true,
    command: "submitDraft",
    result: { seat: "agent", outcome: "submitted", enterPresses: 1, screenHash: "1f" },
  });
});

test("a human look shows the exact submission command and the press reports what it did", async () => {
  const look = await runSubmitDraft(["agent"], { reply: answered("draft", 0, WIRE_SEEN) });
  const out = look.out.join("\n");
  expect(look.code).toBe(EXIT_CODE.ok);
  expect(out).toContain(SEEN.text);
  expect(out).toContain(SEEN.id);
  expect(out).toContain("nothing was pressed");
  expect(out).toContain("rows a box hides below what it shows, if any, are not read either");
  const command = `seatd submit-draft agent --draft ${SEEN.id}`;
  expect(out).toContain(command);
  const ran = await runSubmitDraft(command.split(" ").slice(2), { reply: answered("submitted", 1) });
  expect(ran.code).toBe(EXIT_CODE.ok);
  expect(ran.out.join("\n")).toContain("pressed Enter once on the draft in agent");
});

test("a refused draft reports the observed Enter count and hash, whether failure preceded or followed the press", async () => {
  for (const [outcome, error, enterPresses] of [
    ["dialog", "DIALOG_OPEN", 0],
    ["inputHidden", "INPUT_HIDDEN", 0],
    ["noDraft", "NO_DRAFT", 0],
    ["notCleared", "NOT_CLEARED", 1],
    ["seatEnded", "SEAT_ENDED", 1],
  ] as const) {
    const variants = [["--draft", SEEN.id]];
    if (enterPresses === 0) {
      variants.push([]);
    }
    for (const flags of variants) {
      const label = [outcome, ...flags].join(" ");
      const ran = await runSubmitDraft(["agent", ...flags, "--json"], {
        reply: answered(outcome, enterPresses),
      });
      expect(ran.code, label).toBe(EXIT_CODE.deliveryFailed);
      expect(JSON.parse(ran.out.join("")), label).toMatchObject({
        ok: false,
        command: "submitDraft",
        error,
        result: { seat: "agent", outcome, enterPresses, screenHash: "1f" },
      });
    }
  }
  const human = await runSubmitDraft(["agent", "--draft", SEEN.id], { reply: answered("notCleared", 1) });
  expect(human.code).toBe(EXIT_CODE.deliveryFailed);
  expect(human.err.join("\n")).toContain("look again");
});

test("a changed draft exits 5 as DRAFT_CHANGED, and a person reads the new text, its id and how to submit it", async () => {
  const now = { id: "b".repeat(ID_DIGITS), text: "fix the tests, then the docs" };
  const json = await runSubmitDraft(["agent", "--draft", SEEN.id, "--json"], {
    reply: answered("draftChanged", 0, now),
  });
  const human = await runSubmitDraft(["agent", "--draft", SEEN.id], {
    reply: answered("draftChanged", 0, now),
  });
  expect(json.code).toBe(EXIT_CODE.deliveryFailed);
  expect(JSON.parse(json.out.join(""))).toMatchObject({
    ok: false,
    error: "DRAFT_CHANGED",
    result: { outcome: "draftChanged", enterPresses: 0, draft: now },
  });
  const said = human.err.join("\n");
  expect(said).toContain(now.text);
  expect(said).toContain(`seatd submit-draft agent --draft ${now.id}`);
});

describe("seatd submit-draft refused", () => {
  test("a daemon refusal keeps its error and distinguishes a missing seat from a denied press", async () => {
    for (const [seat, error, reason, code] of [
      ["ghost", "UNKNOWN_SEAT", "no screen for seat: ghost", EXIT_CODE.unknown],
      [
        "sh",
        "BACKEND_DENIED",
        "submit-draft refused: this seat's provider is a login shell",
        EXIT_CODE.refused,
      ],
    ] as const) {
      const ran = await runSubmitDraft([seat, "--json"], { reply: { ok: false, error, reason } });
      expect(ran.code, seat).toBe(code);
      expect(JSON.parse(ran.out.join("")), seat).toMatchObject({ ok: false, error, reason });
    }
  });

  test("unsupported daemon and missing target both prevent a press but return different exit codes", async () => {
    const ran = await runSubmitDraft(["agent", "--json"], {
      reply: answered("submitted", 1),
      capabilities: ["seat-status"],
    });
    expect(ran.code).toBe(EXIT_CODE.refused);
    expect(JSON.parse(ran.out.join("")).reason).toStartWith("daemon-too-old");
    expect(ran.asked).toEqual([]);
    const absent = await runSubmitDraft([], { reply: answered("submitted", 1) });
    expect(absent.code).toBe(EXIT_CODE.usage);
    expect(absent.asked).toEqual([]);
  });
});

test("submit-draft help explains how to look, the limits of a press and the failure codes", () => {
  const lines = helpBlock("submitDraft", PLAIN_LOOK).map(plainText);
  const page = lines.join(" ").replace(WHITESPACE_RUN, " ");
  expect(page).toContain("how an agent finds out what the draft is");
  expect(page).toContain("--draft <id>");
  expect(page).toContain("at most once");
  expect(page).toContain("on the frame it looked at");
  expect(page).toContain("never types, edits or clears text");
  expect(page).toContain("not that the program started a turn");
  expect(page).toContain("look again");
  expect(page).toContain("rows shown");
  expect(page).toContain("completion menu");
  expect(page).toContain("not verified against live programs");
  expect(page).toContain("NOT_CLEARED");
  expect(page).toContain("DRAFT_CHANGED");
  expect(page).toContain("SEAT_ENDED");
  expect(lines.some((line) => UNKNOWN_SEAT_CODE.test(line))).toBe(true);
  expect(lines.some((line) => NOT_SUBMITTED_CODE.test(line))).toBe(true);
});
