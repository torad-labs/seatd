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
 * handshake and `submitDraft`. Only a submitted draft exits 0; every other outcome exits 5 with the daemon's answer
 * under --json; an unknown seat exits 3, a refusal 4, and a daemon without the capability is asked nothing.
 */

const TOKEN_LENGTH = 64;
const TOKEN = "a".repeat(TOKEN_LENGTH);
const UNKNOWN_SEAT_CODE = /\b3\b.*unknown seat/u;
const NOT_SUBMITTED_CODE = /\b5\b.*not submitted/u;
/** send-key, send-keys, type, interrupt and submit-draft. */
const KEYBOARD_COMMANDS = 5;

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

function answered(outcome: string, enterPresses: number): JsonValue {
  return { ok: true, result: { outcome, enterPresses, screenHash: "1f" } };
}

describe("seatd submit-draft on a draft the daemon saw", () => {
  test("a submitted draft exits 0, sends the seat alone, and --json writes the outcome", async () => {
    const ran = await runSubmitDraft(["agent", "--json"], { reply: answered("submitted", 1) });
    expect(ran.code).toBe(EXIT_CODE.ok);
    expect(ran.asked).toEqual([{ verb: "submitDraft", args: { seat: "agent" } }]);
    expect(ran.out.map((line) => JSON.parse(line))).toEqual([
      {
        ok: true,
        command: "submitDraft",
        result: { seat: "agent", outcome: "submitted", enterPresses: 1, screenHash: "1f" },
      },
    ]);
  });

  test("a person reads that Enter was pressed once and the box emptied", async () => {
    const ran = await runSubmitDraft(["agent"], { reply: answered("submitted", 1) });
    expect(ran.code).toBe(EXIT_CODE.ok);
    expect(ran.out.join("\n")).toContain("pressed Enter once on the draft in agent");
  });

  test.each([
    ["notCleared", 1, "NOT_CLEARED"],
    ["dialog", 0, "DIALOG_OPEN"],
    ["inputHidden", 0, "INPUT_HIDDEN"],
    ["noDraft", 0, "NO_DRAFT"],
  ] as const)("%s exits 5 as %s, with the daemon's answer under --json", async (outcome, presses, error) => {
    const ran = await runSubmitDraft(["agent", "--json"], { reply: answered(outcome, presses) });
    expect(ran.code).toBe(EXIT_CODE.deliveryFailed);
    expect(JSON.parse(ran.out.join(""))).toMatchObject({
      ok: false,
      command: "submitDraft",
      error,
      result: { seat: "agent", outcome, enterPresses: presses, screenHash: "1f" },
    });
  });

  test("notCleared tells a person not to press Enter again blindly", async () => {
    const ran = await runSubmitDraft(["agent"], { reply: answered("notCleared", 1) });
    expect(ran.code).toBe(EXIT_CODE.deliveryFailed);
    expect(ran.err.join("\n")).toContain("read the screen before pressing anything again");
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
  const page = helpBlock("submitDraft", PLAIN_LOOK).map(plainText).join("\n");

  test("says what it guarantees and what it does not", () => {
    expect(page).toContain("at most once");
    expect(page).toContain("never types, edits or clears text");
    expect(page).toContain("not that the program started a turn");
    expect(page).toContain("read the screen before pressing anything again");
  });

  test("lists exit 5 for a draft that was not submitted, and 3 for an unknown seat", () => {
    expect(page).toContain("NOT_CLEARED");
    expect(page).toMatch(UNKNOWN_SEAT_CODE);
    expect(page).toMatch(NOT_SUBMITTED_CODE);
  });

  test("is listed under Keyboard on the summary", () => {
    const lines = helpBlock(undefined, PLAIN_LOOK).map(plainText);
    const heading = lines.indexOf("Keyboard");
    const keyboard = lines.slice(heading + 1, heading + 1 + KEYBOARD_COMMANDS);
    expect(keyboard.some((line) => line.startsWith("  submit-draft "))).toBe(true);
  });
});
