import { describe, expect, test } from "bun:test";
import type { JsonObject, JsonValue } from "@seatd/protocol/json-value.types";
import { EXIT_CODE } from "../cli/exit-codes.policy.ts";
import { helpBlock } from "../cli/help-pages.policy.ts";
import { runSeatd } from "../cli/seatd-run.service.ts";
import { PLAIN_LOOK } from "../style/look.policy.ts";
import { plainText } from "../style/paint.policy.ts";
import { startDaemon } from "./_inspect-daemon.ts";

/*
 * `seatd submit-draft` against a real client over a real unix socket, the daemon a stand-in that answers the
 * handshake and `submitDraft`. A look exits 0 with the draft it found; a press exits 0 only when the draft was
 * submitted; every other outcome exits 5 with the daemon's answer under --json; an unknown seat exits 3, a refusal
 * 4, and a daemon without the capability is asked nothing.
 */

const TOKEN_LENGTH = 64;
const TOKEN = "a".repeat(TOKEN_LENGTH);
const UNKNOWN_SEAT_CODE = /\b3\b.*unknown seat/u;
const NOT_SUBMITTED_CODE = /\b5\b.*not submitted/u;
const WHITESPACE_RUN = /\s+/gu;
/** send-key, send-keys, type, interrupt and submit-draft. */
const KEYBOARD_COMMANDS = 5;
/** A draft id as a look gives it: 16 lowercase hex digits. */
const ID_DIGITS = 16;
const SEEN: { readonly id: string; readonly text: string } = {
  id: "a".repeat(ID_DIGITS),
  text: "fix the tests",
};

interface Ran {
  readonly code: number;
  readonly out: readonly string[];
  readonly err: readonly string[];
  readonly asked: readonly JsonObject[];
}

function makeRoot(): string {
  const made = Bun.spawnSync(["mktemp", "-d", "/tmp/seatd-submit-draft-cli.XXXXXX"]);
  if (made.exitCode !== 0) {
    throw new Error(made.stderr.toString());
  }
  return made.stdout.toString().trim();
}

function removeRoot(root: string): void {
  const removed = Bun.spawnSync(["rm", "-rf", "--", root]);
  if (removed.exitCode !== 0) {
    throw new Error(removed.stderr.toString());
  }
}

async function runSubmitDraft(
  words: readonly string[],
  daemon: { readonly reply: JsonValue; readonly capabilities?: readonly string[] },
): Promise<Ran> {
  const root = makeRoot();
  const asked: JsonObject[] = [];
  const served = startDaemon(
    (request: JsonObject): JsonValue => {
      asked.push(request);
      return daemon.reply;
    },
    { verb: "submitDraft", root, capabilities: daemon.capabilities ?? ["submit-draft"] },
  );
  const out: string[] = [];
  const err: string[] = [];
  try {
    const code = await runSeatd({
      argv: ["submit-draft", ...words, "--root", root],
      environment: {
        env: Object.fromEntries([["SEATD_SEAT_TOKEN", TOKEN]]),
        cwd: "/",
        isStdinTty: false,
        output: {
          out: (line: string): number => out.push(line),
          err: (line: string): number => err.push(line),
        },
        readStdin: async (): Promise<string> => "",
      },
    });
    return { code, out, err, asked };
  } finally {
    served.stop();
    removeRoot(root);
  }
}

function answered(outcome: string, enterPresses: number, draft?: JsonObject): JsonValue {
  if (draft === undefined) {
    return { ok: true, result: { outcome, enterPresses, screenHash: "1f" } };
  }
  return { ok: true, result: { outcome, enterPresses, screenHash: "1f", draft } };
}

describe("seatd submit-draft <seat>: a look, which presses nothing", () => {
  test("a draft exits 0, sends the seat alone, and --json writes its text and id", async () => {
    const ran = await runSubmitDraft(["agent", "--json"], { reply: answered("draft", 0, SEEN) });
    expect(ran.code).toBe(EXIT_CODE.ok);
    expect(ran.asked).toEqual([{ verb: "submitDraft", args: { seat: "agent" } }]);
    expect(ran.out.map((line) => JSON.parse(line))).toEqual([
      {
        ok: true,
        command: "submitDraft",
        result: { seat: "agent", outcome: "draft", enterPresses: 0, screenHash: "1f", draft: SEEN },
      },
    ]);
  });

  test("a person reads the text, its id, that nothing was pressed, and the exact command that submits it", async () => {
    const ran = await runSubmitDraft(["agent"], { reply: answered("draft", 0, SEEN) });
    const out = ran.out.join("\n");
    expect(ran.code).toBe(EXIT_CODE.ok);
    expect(out).toContain(SEEN.text);
    expect(out).toContain(SEEN.id);
    expect(out).toContain("nothing was pressed");
    expect(out).toContain(`seatd submit-draft agent --draft ${SEEN.id}`);
  });

  test.each([
    ["dialog", "DIALOG_OPEN"],
    ["inputHidden", "INPUT_HIDDEN"],
    ["noDraft", "NO_DRAFT"],
  ] as const)("%s exits 5 as %s", async (outcome, error) => {
    const ran = await runSubmitDraft(["agent", "--json"], { reply: answered(outcome, 0) });
    expect(ran.code).toBe(EXIT_CODE.deliveryFailed);
    expect(JSON.parse(ran.out.join(""))).toMatchObject({
      ok: false,
      error,
      result: { seat: "agent", outcome, enterPresses: 0 },
    });
  });
});

describe("seatd submit-draft <seat> --draft <id>: a press on the text the look reported", () => {
  test("a submitted draft exits 0, sends the seat and the id, and --json writes the outcome", async () => {
    const ran = await runSubmitDraft(["agent", "--draft", SEEN.id, "--json"], {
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

  test("a person reads that Enter was pressed once and the box emptied", async () => {
    const ran = await runSubmitDraft(["agent", "--draft", SEEN.id], { reply: answered("submitted", 1) });
    expect(ran.code).toBe(EXIT_CODE.ok);
    expect(ran.out.join("\n")).toContain("pressed Enter once on the draft in agent");
  });

  test.each([
    ["notCleared", 1, "NOT_CLEARED"],
    ["seatEnded", 1, "SEAT_ENDED"],
    ["dialog", 0, "DIALOG_OPEN"],
    ["inputHidden", 0, "INPUT_HIDDEN"],
    ["noDraft", 0, "NO_DRAFT"],
  ] as const)("%s exits 5 as %s, with the daemon's answer under --json", async (outcome, presses, error) => {
    const ran = await runSubmitDraft(["agent", "--draft", SEEN.id, "--json"], {
      reply: answered(outcome, presses),
    });
    expect(ran.code).toBe(EXIT_CODE.deliveryFailed);
    expect(JSON.parse(ran.out.join(""))).toMatchObject({
      ok: false,
      command: "submitDraft",
      error,
      result: { seat: "agent", outcome, enterPresses: presses, screenHash: "1f" },
    });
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

  test("notCleared tells a person to look again rather than press again", async () => {
    const ran = await runSubmitDraft(["agent", "--draft", SEEN.id], { reply: answered("notCleared", 1) });
    expect(ran.code).toBe(EXIT_CODE.deliveryFailed);
    expect(ran.err.join("\n")).toContain("look again");
  });
});

describe("seatd submit-draft refused", () => {
  test("an unknown seat exits 3", async () => {
    const reply = { ok: false, error: "UNKNOWN_SEAT", reason: "no screen for seat: ghost" };
    const ran = await runSubmitDraft(["ghost", "--json"], { reply });
    expect(ran.code).toBe(EXIT_CODE.unknown);
    expect(JSON.parse(ran.out.join(""))).toMatchObject({ ok: false, error: "UNKNOWN_SEAT" });
  });

  test("a refusal exits 4 with the daemon's reason", async () => {
    const reason = "submit-draft refused: this seat's provider is a login shell";
    const ran = await runSubmitDraft(["sh", "--json"], {
      reply: { ok: false, error: "BACKEND_DENIED", reason },
    });
    expect(ran.code).toBe(EXIT_CODE.refused);
    expect(JSON.parse(ran.out.join(""))).toMatchObject({ ok: false, error: "BACKEND_DENIED", reason });
  });

  test("a daemon without submit-draft is told daemon-too-old, exit 4, and asked nothing", async () => {
    const ran = await runSubmitDraft(["agent", "--json"], {
      reply: answered("submitted", 1),
      capabilities: ["seat-status"],
    });
    expect(ran.code).toBe(EXIT_CODE.refused);
    expect(JSON.parse(ran.out.join("")).reason).toStartWith("daemon-too-old");
    expect(ran.asked).toEqual([]);
  });

  test("no seat is a usage error, exit 2, and asks nothing", async () => {
    const ran = await runSubmitDraft([], { reply: answered("submitted", 1) });
    expect(ran.code).toBe(EXIT_CODE.usage);
    expect(ran.asked).toEqual([]);
  });
});

describe("seatd help submit-draft", () => {
  /** The page as one line, since its note wraps wherever the terminal's width puts the breaks. */
  const page = helpBlock("submitDraft", PLAIN_LOOK).map(plainText).join(" ").replace(WHITESPACE_RUN, " ");

  test("says how to find the draft, what it guarantees, and what it does not", () => {
    expect(page).toContain("how an agent finds out what the draft is");
    expect(page).toContain("--draft <id>");
    expect(page).toContain("at most once");
    expect(page).toContain("on the frame it looked at");
    expect(page).toContain("never types, edits or clears text");
    expect(page).toContain("not that the program started a turn");
    expect(page).toContain("look again");
  });

  test("states its limits: visible rows only, and a slash command's completion menu, not verified live", () => {
    expect(page).toContain("rows shown");
    expect(page).toContain("completion menu");
    expect(page).toContain("not verified against live programs");
  });

  test("lists exit 5 for a draft that was not submitted, and 3 for an unknown seat", () => {
    expect(page).toContain("NOT_CLEARED");
    expect(page).toContain("DRAFT_CHANGED");
    expect(page).toContain("SEAT_ENDED");
    const lines = helpBlock("submitDraft", PLAIN_LOOK).map(plainText);
    expect(lines.some((line) => UNKNOWN_SEAT_CODE.test(line))).toBe(true);
    expect(lines.some((line) => NOT_SUBMITTED_CODE.test(line))).toBe(true);
  });

  test("is listed under Keyboard on the summary", () => {
    const lines = helpBlock(undefined, PLAIN_LOOK).map(plainText);
    const heading = lines.indexOf("Keyboard");
    const keyboard = lines.slice(heading + 1, heading + 1 + KEYBOARD_COMMANDS);
    expect(keyboard.some((line) => line.startsWith("  submit-draft "))).toBe(true);
  });
});
