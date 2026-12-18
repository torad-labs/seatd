import { describe, expect, test } from "bun:test";
import type { HarnessProfile } from "#features/harnesses/harness.types.ts";
import type { StatusActivityObservation, StatusActivityState } from "#features/status/status.types.ts";
import { activityOf } from "#features/status/status-activity.policy.ts";
import { harnessCatalogFrom } from "./harness-profile-config.ts";
import { type TurnFrame, viewOf } from "./turn-frame.ts";

/** Working seats' screens that seatd once called waiting (fixtures/busy-claude-screens/README.md). */
const BUSY = new URL("../../../../fixtures/busy-claude-screens/", import.meta.url);
const CORPUS = new URL("../../../../fixtures/screen-corpus/frames/", import.meta.url);
const BUSY_SCREENS = ["code-on-screen.txt", "quoted-message.txt", "test-diff.txt"];
const QUESTION_WORDS = "  const footer = /Enter to confirm|Esc to cancel/u;";
const SPINNER = /^\S [^\n]+… \(/u;

const catalog = harnessCatalogFrom("[]");

function claude(): HarnessProfile {
  if (!catalog.ok) {
    throw new Error(catalog.error);
  }
  const profile = catalog.value.profileOf("claude");
  if (profile === undefined) {
    throw new Error("the shipped catalog has no claude profile");
  }
  return profile;
}

/** The seat as seatd reads it: Claude Code's live record says what it does, and the screen may refine that. */
function stateOf(frame: string, program: "working" | "idle"): StatusActivityState {
  const observation: StatusActivityObservation = {
    observedAt: 10_000,
    openedAt: 1000,
    startedAt: 1000,
    lastOutputAt: 9000,
    frame,
    patterns: claude().status,
    processes: {
      sampledAt: 10_000,
      coverage: "scope",
      processCount: 3,
      cpuDeltaTicks: 2,
      hasRunnable: false,
      hasIoWait: false,
      hasUnresolvedWaits: false,
      terminalInputCount: 0,
      isComplete: true,
      uncertainties: [],
    },
    program: { state: program, at: 5000 },
  };
  return activityOf(false, observation).state;
}

/**
 * The seat with no live record and quiet processes, so only the shipped profile's screen patterns decide; an
 * `terminalInputCount` above zero makes the kernel's terminal input read confirmation the state rests on.
 */
function quietObservation(frame: string, terminalInputCount: number): StatusActivityObservation {
  return {
    observedAt: 10_000,
    openedAt: 1000,
    startedAt: 1000,
    lastOutputAt: undefined,
    frame,
    patterns: claude().status,
    processes: {
      sampledAt: 10_000,
      coverage: "scope",
      processCount: 3,
      cpuDeltaTicks: 0,
      hasRunnable: false,
      hasIoWait: false,
      hasUnresolvedWaits: false,
      terminalInputCount,
      isComplete: true,
      uncertainties: [],
    },
  };
}

function turnOf(frame: string): TurnFrame {
  const profile = claude();
  if (profile.inputBox === undefined) {
    throw new Error("the shipped claude profile has no input box");
  }
  return { frame, profile, box: profile.inputBox, rows: 24, columns: 80 };
}

async function screen(file: string): Promise<string> {
  return await Bun.file(new URL(file, BUSY)).text();
}

/** The screen with the question's words printed on one row above the spinner, for each such row. */
function withWordsAbove(frame: string): string[] {
  const rows = frame.split("\n");
  const spinner = rows.findIndex((row) => SPINNER.test(row));
  if (spinner < 0) {
    throw new Error("a busy screen without its spinner line");
  }
  return Array.from({ length: spinner + 1 }, (_, at) =>
    [...rows.slice(0, at), QUESTION_WORDS, ...rows.slice(at)].join("\n"),
  );
}

describe("a working seat with a question's words on its screen", () => {
  for (const file of BUSY_SCREENS) {
    test(`${file} reads as working, never waiting`, async () => {
      const frame = await screen(file);
      expect(stateOf(frame, "working")).toBe("working");
      expect(viewOf(turnOf(frame))).not.toBe("dialog");
    });

    test(`${file} stays working wherever above the spinner the words are printed`, async () => {
      for (const frame of withWordsAbove(await screen(file))) {
        expect(stateOf(frame, "working")).toBe("working");
        expect(viewOf(turnOf(frame))).not.toBe("dialog");
      }
    });
  }

  test("a seat that finished with those words in its output reads as idle", async () => {
    const rows = (await screen("code-on-screen.txt")).split("\n");
    const spinner = rows.findIndex((row) => SPINNER.test(row));
    const finished = [...rows.slice(0, spinner), ...rows.slice(spinner + 2)].join("\n");
    expect(stateOf(finished, "idle")).toBe("idle");
  });
});

describe("a question Claude Code really asks", () => {
  test("the folder trust question reads as waiting, though the live record says working", async () => {
    const corpus: { readonly frames: readonly string[] } = await Bun.file(
      new URL("claude-startup.json", CORPUS),
    ).json();
    const trust = corpus.frames.find((frame) => frame.includes("Enter to confirm"));
    if (trust === undefined) {
      throw new Error("the startup corpus has no trust question");
    }
    expect(stateOf(trust, "working")).toBe("waiting");
    expect(viewOf(turnOf(trust))).toBe("dialog");
  });
});

describe("the shipped Claude profile's own screen patterns", () => {
  test("the footer's esc to interrupt alone, with no spinner line, still reads as working", async () => {
    const rows = (await screen("code-on-screen.txt")).split("\n");
    const spinner = rows.findIndex((row) => SPINNER.test(row));
    const finished = [...rows.slice(0, spinner), ...rows.slice(spinner + 2)].join("\n");
    expect(finished).toContain("esc to interrupt");
    expect(activityOf(false, quietObservation(finished, 0))).toMatchObject({
      state: "working",
      source: "profile",
    });
  });

  test("a question's words beside the empty prompt read as idle, not waiting", () => {
    const frame = "Quick safety check: proceed with this folder?\n❯ ";
    expect(activityOf(false, quietObservation(frame, 1))).toMatchObject({ state: "idle", source: "profile" });
  });
});
