import { describe, expect, test } from "bun:test";
import { createRioScreenEngineFactory } from "#adapters/rio-screen/rio-screen.adapter.ts";
import type { HarnessProfile } from "#features/harnesses/harness.types.ts";
import { inputComposerOf } from "#features/harnesses/input-composer.policy.ts";
import {
  ENTER,
  limits,
  PASTE_END,
  PASTE_START,
  type Rig,
  START_MS,
  seat,
  settle,
} from "#features/submit/_submit-world.ts";
import { isInputEmpty, readInputLine, showsInputBox } from "#features/submit/input-line.policy.ts";
import { createScreenObserverMemory } from "#features/submit/screen-observer.memory.ts";
import { createSeatKeyboardMemory } from "#features/submit/seat-keyboard.memory.ts";
import { createSubmitService } from "#features/submit/submit.service.ts";
import { createManualClock } from "#kernel/manual-clock.memory.ts";
import { createSeatInputGate } from "#kernel/seat-input-gate.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { harnessCatalogFrom } from "./harness-profile-config.ts";

/** Live seats' screens at rest, read with readStyledScreen on November 19, 2026 (fixtures/idle-composers/README.md). */
const CORPUS = new URL("../../../../fixtures/idle-composers/", import.meta.url);
const CODEX_0_169 = new URL("../../../../fixtures/screen-state/codex-0.169.0/", import.meta.url);
const INVERSE = "\u001b[7m";
const BOLD = "\u001b[1m";
const RESET = "\u001b[0m";
const NO_BREAK_SPACE = " ";
const CODEX_PLACEHOLDER = "Ask Codex to do anything";
const CLAUDE_SUGGESTION = "Once fixed, resend your message";

interface Capture {
  readonly file: string;
  readonly cols: number;
  readonly rows: number;
  readonly input: string;
}

interface Frame {
  readonly provider: "claude" | "codex";
  readonly rows: readonly string[];
  readonly cols: number;
}

const factory = createRioScreenEngineFactory({ libraryPath: undefined, scrollback: 0 });
const catalog = harnessCatalogFrom("[]");

function profileOf(provider: "claude" | "codex"): HarnessProfile {
  if (!catalog.ok) {
    throw new Error(catalog.error);
  }
  const profile = catalog.value.profileOf(provider);
  if (profile === undefined) {
    throw new Error(`the shipped catalog has no ${provider} profile`);
  }
  return profile;
}

const captures: readonly Capture[] = (await Bun.file(new URL("capture-metadata.json", CORPUS)).json()).frames;

async function frameOf(file: string): Promise<Frame> {
  const capture = captures.find((candidate) => candidate.file === file);
  if (capture === undefined) {
    throw new Error(`no capture ${file}`);
  }
  const text = await Bun.file(new URL(file, CORPUS)).text();
  let provider: Frame["provider"] = "claude";
  if (file.startsWith("codex")) {
    provider = "codex";
  }
  return { provider, rows: text.split("\n"), cols: capture.cols };
}

/** What submit reads off the rows, drawn on a fresh screen of the capture's size, through the shipped profile. */
function readFrame(frame: Frame): string {
  const profile = profileOf(frame.provider);
  using screen = factory.create({ cols: frame.cols, rows: frame.rows.length });
  screen.feed(new TextEncoder().encode(frame.rows.join("\r\n")));
  return readInputLine(screen.frame(), {
    box: profile.inputBox,
    composer: inputComposerOf(profile),
    readCells: () => screen.cells(),
  });
}

/** Whether the input wait sees Claude Code's box drawn in the rows, on the real screen engine, through the shipped profile. */
function showsBox(frame: Frame): boolean {
  const box = profileOf("claude").inputBox;
  if (box === undefined) {
    throw new Error("the shipped claude profile has no input box");
  }
  using screen = factory.create({ cols: frame.cols, rows: frame.rows.length });
  screen.feed(new TextEncoder().encode(frame.rows.join("\r\n")));
  return showsInputBox(screen.frame(), box);
}

/** The row the composer is drawn on: Claude Code's prompt row, or Codex's placeholder row, the lowest one. */
function composerRowOf(frame: Frame): number {
  return frame.rows.findLastIndex((row) => {
    if (frame.provider === "claude") {
      return row.startsWith("❯");
    }
    return row.includes(CODEX_PLACEHOLDER) && row.includes("›");
  });
}

/** The composer row holding `typed` as each program draws typed text: normal intensity, Claude's cursor after it. */
function typedRow(provider: Frame["provider"], typed: string): string {
  if (provider === "claude") {
    return `❯${NO_BREAK_SPACE}${typed}${INVERSE} ${RESET}`;
  }
  return `${BOLD}›${RESET} ${typed}`;
}

/** The frame with its composer row replaced by `row`; the captured row when `row` is undefined. */
function withComposer(frame: Frame, row: string | undefined): Frame {
  if (row === undefined) {
    return frame;
  }
  const rows = [...frame.rows];
  rows[composerRowOf(frame)] = row;
  return { ...frame, rows };
}

const IDLE = captures.filter((capture) => capture.input === "").map((capture) => capture.file);
const IDLE_CLAUDE = IDLE.filter((file) => file.startsWith("claude"));
/** Seats a supervisor froze, resized while frozen: the program never drew the box again at the new size. */
const FROZEN = ["claude-2.1.328-frozen-after-resize.ansi", "claude-2.1.328-frozen-working-after-resize.ansi"];

describe("an idle composer under ordinary history, on live seats' screens", () => {
  test("every captured idle composer reads empty, whatever stands above it", async () => {
    for (const file of IDLE) {
      expect([file, readFrame(await frameOf(file))]).toEqual([file, ""]);
    }
  });

  test("Codex's composer reads empty under a startup panel with another version's banner", async () => {
    const initial = await Bun.file(new URL("initial.ansi", CODEX_0_169)).text();
    const rows = initial.replaceAll("v0.169.0", "v0.170.0").split("\n");
    expect(readFrame({ provider: "codex", rows, cols: 100 })).toBe("");
  });

  test("text typed into each captured composer is read as input, never as empty", async () => {
    for (const file of IDLE) {
      const frame = await frameOf(file);
      expect(readFrame(withComposer(frame, typedRow(frame.provider, "host: hello")))).toBe("host: hello");
    }
  });

  test("a typed row ending in a rule glyph is text in each Claude Code box, never its bottom rule", async () => {
    for (const file of IDLE_CLAUDE) {
      const frame = await frameOf(file);
      const rows = [...frame.rows];
      rows.splice(composerRowOf(frame), 1, `❯${NO_BREAK_SPACE}host: a`, "  b ─");
      expect([file, readFrame({ ...frame, rows })]).toEqual([file, "host: a\nb ─"]);
    }
  });

  test("Claude Code's suggestion words typed, the cursor home over their first glyph, are input", async () => {
    const frame = await frameOf("claude-2.1.328-api-error-suggestion.ansi");
    const [first, ...rest] = CLAUDE_SUGGESTION;
    const homed = `❯${NO_BREAK_SPACE}${INVERSE}${first}${RESET}${rest.join("")}`;
    expect(readFrame(withComposer(frame, homed))).toBe(CLAUDE_SUGGESTION);
    expect(readFrame(withComposer(frame, `❯${NO_BREAK_SPACE}${INVERSE}x${RESET}`))).toBe("x");
  });

  test("the input wait sees each captured idle Claude Code box, its seat's name cut or filling a narrow top rule", async () => {
    for (const file of IDLE_CLAUDE) {
      expect([file, showsBox(await frameOf(file))]).toEqual([file, true]);
    }
  });

  test("a frozen program's last drawing, cut by a resize under its prompt, shows no box and never reads empty", async () => {
    for (const file of FROZEN) {
      const frame = await frameOf(file);
      expect([file, showsBox(frame), isInputEmpty(readFrame(frame))]).toEqual([file, false, false]);
    }
  });

  test("a permission dialog in place of the input box is never read empty", async () => {
    expect(isInputEmpty(readFrame(await frameOf("claude-2.1.328-permission-dialog.ansi")))).toBe(false);
  });
});

/**
 * A seat showing a captured screen. Its composer starts on the captured idle row, or holding a draft when it is
 * given one; a paste is drawn as typed text, and Enter sends it and brings the idle row back. Every frame is
 * drawn on the real screen engine and read through the shipped profile.
 */
function capturedRig(frame: Frame, options: { readonly draft?: string } = {}): Rig {
  const clock = createManualClock({ startMs: START_MS });
  const keyboard = createSeatKeyboardMemory();
  const screen = createScreenObserverMemory();
  let buffer = options.draft ?? "";
  const draw = (): void => {
    let row: string | undefined;
    if (buffer.length > 0) {
      row = typedRow(frame.provider, buffer);
    }
    screen.show(seat, readFrame(withComposer(frame, row)));
  };
  keyboard.addSeat(seat);
  draw();
  keyboard.onKeys((_target: SeatName, keys: string): void => {
    if (keys === ENTER) {
      buffer = "";
    } else if (keys.startsWith(PASTE_START)) {
      buffer += keys.slice(PASTE_START.length, -PASTE_END.length);
    }
    draw();
  });
  const seatInput = createSeatInputGate();
  const service = createSubmitService({ keyboard, screen, clock, limits, seatInput });
  return { clock, keyboard, screen, seatInput, service };
}

describe("the closed loop over live seats' idle screens", () => {
  test("each sees the composer empty without a key, pastes, sees the echo and submits", async () => {
    for (const file of IDLE) {
      const { clock, keyboard, service } = capturedRig(await frameOf(file));

      const result = await settle(clock, service.submit(seat, "host: carry on"));

      expect<unknown>([file, result.ok && result.value.outcome]).toEqual([
        file,
        { kind: "submitted", attempts: 1 },
      ]);
      expect(keyboard.sent(seat)).toEqual([`${PASTE_START}host: carry on${PASTE_END}`, ENTER]);
    }
  });

  test("a composer holding a draft gets no key and no paste, and still shows the draft", async () => {
    for (const file of IDLE) {
      const { clock, keyboard, screen, service } = capturedRig(await frameOf(file), {
        draft: "half a thought",
      });
      const before = screen.readInputLine(seat);

      const result = await settle(clock, service.submit(seat, "host: carry on"));

      expect<unknown>([file, result.ok && result.value.outcome]).toEqual([
        file,
        { kind: "inputNotEmpty", attempts: 0 },
      ]);
      expect(keyboard.sent(seat)).toEqual([]);
      expect(screen.readInputLine(seat)).toEqual(before);
    }
  });
});
