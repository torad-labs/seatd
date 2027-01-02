import type { NativeTerminal } from "../../composition/platform.ts";
import { footer, idle } from "./agy-picker.policy.ts";
import type { TerminalOwner } from "./agy-terminal-owner.types.ts";
import type { TerminalProfile } from "./agy-terminal-profile.policy.ts";

type Screen = ReturnType<typeof NativeTerminal>;
interface Paint {
  screen: Screen;
  previous: string | undefined;
  ui: TerminalProfile;
}

// A missing or half-painted help row can leave the same empty input
// and lower rule on screen, including above a live task panel.
function blankPromptRow(frame: string | undefined, ui: TerminalProfile): number | undefined {
  if (frame === undefined) {
    return;
  }
  const rows = frame.trimEnd().split("\n");
  // Erasing the prompt glyph alone leaves both rules and the stale footer
  // intact. The next ">" can still be the first byte of a draft.
  const prompt = rows.findLastIndex(
    (row, index) =>
      row === ui.labels.prompt || (row === "" && ui.patterns.border.test(rows[index - 1] ?? "")),
  );
  if (prompt < 0 || !ui.patterns.border.test(rows[prompt + 1] ?? "")) {
    return;
  }
  if (rows.slice(-2).some((row) => ui.patterns.border.test(row))) {
    return prompt;
  }
  return undefined;
}

function editorChanged(previous: string | undefined, frame: string, ui: TerminalProfile): boolean {
  if (previous === undefined) {
    return true;
  }
  if (idle(previous, ui) && idle(frame, ui)) {
    const before = footer(previous, ui);
    const after = footer(frame, ui);
    return before?.name !== after?.name || before?.effort !== after?.effort;
  }
  const prompt = blankPromptRow(previous, ui);
  return prompt === undefined || prompt !== blankPromptRow(frame, ui);
}

// A repaint can restore the same idle editor in one PTY delivery. Only
// Rio can tell whether these bytes actually painted the two visible rows.
function paintsRow(screen: Screen, bytes: Uint8Array, row: number, width: number): boolean {
  const start = screen.cursor();
  const damaged = screen.feed(bytes);
  const end = screen.cursor();
  return damaged && start.y === row && start.x === 0 && end.y === row && end.x === width;
}

function feedRange(screen: Screen, bytes: Uint8Array, start: number, end: number = bytes.length): void {
  if (start < end) {
    screen.feed(bytes.subarray(start, end));
  }
}

function feedEditor(bytes: Uint8Array, context: Paint): boolean {
  const { screen, previous, ui } = context;
  const row = blankPromptRow(previous, ui);
  if (previous === undefined || row === undefined) {
    screen.feed(bytes);
    return false;
  }
  const rows = previous.trimEnd().split("\n");
  // The markers are ASCII. A single-byte decode keeps offsets into the
  // original PTY data even with UTF-8 rules, model names and SGR styling.
  const offsets = new TextDecoder("latin1").decode(bytes);
  const encoded = (text: string): string => new TextDecoder("latin1").decode(new TextEncoder().encode(text));
  const glyph = encoded(ui.labels.prompt);
  const footerStart = offsets.lastIndexOf(encoded(ui.labels.idle));
  let prompt = offsets.lastIndexOf(glyph, footerStart);
  if (footerStart < 0) {
    prompt = offsets.lastIndexOf(glyph);
  }
  const effort = footer(previous, ui)?.effort ?? "";
  const tail = offsets.lastIndexOf(effort);
  const moves = offsets.includes("\r") || offsets.includes("\x1b");
  if (!moves || prompt < 0) {
    screen.feed(bytes);
    return false;
  }
  feedRange(screen, bytes, 0, prompt);
  // Rio can already have cleared the entire lower editor before a
  // replacement prompt and a still-incomplete caption in this delivery.
  const cleared = screen.frame().trimEnd().split("\n").length <= row;
  const paintedPrompt = paintsRow(
    screen,
    bytes.subarray(prompt, prompt + glyph.length),
    row,
    Bun.stringWidth(ui.labels.prompt),
  );
  if (cleared || footerStart <= prompt || tail <= footerStart) {
    feedRange(screen, bytes, prompt + glyph.length);
    return cleared && paintedPrompt;
  }
  feedRange(screen, bytes, prompt + glyph.length, footerStart);
  if (effort.length === 0) {
    screen.feed(bytes.subarray(footerStart));
    return paintedPrompt && idle(screen.frame(), ui);
  }
  const end = tail + effort.length;
  const help = rows.at(-1) ?? "";
  const expected = help.slice(0, help.lastIndexOf(effort) + effort.length);
  const caption = bytes.subarray(footerStart, end);
  const paintedFooter = paintsRow(screen, caption, rows.length - 1, Bun.stringWidth(expected));
  feedRange(screen, bytes, end);
  return paintedPrompt && paintedFooter && Bun.stripANSI(new TextDecoder().decode(caption)) === expected;
}

const syncPrefix = "\x1b[?2026";
const syncAnswer = "\x1b[?2026;2$y";

// The start must end a feed. Rio holds only subsequent bytes. A split
// prefix is only a candidate, validated by the terminal parser itself.
function* syncBoundaries(bytes: Uint8Array): Generator<[number, number]> {
  const text = new TextDecoder("latin1").decode(bytes);
  for (const [i, last] of bytes.entries()) {
    if (
      (text[i] === "h" || text[i] === "l") &&
      syncPrefix.endsWith(text.slice(Math.max(0, i - syncPrefix.length), i))
    ) {
      yield [i, last];
    }
  }
}

// Only an explicit end can yield the held bytes for editor inspection.
// A timeout or overflow may flush Rio, but cannot confirm a repaint.
function feedTerminal(bytes: Uint8Array, context: Paint): boolean | undefined {
  const { screen } = context;
  if (!screen.canTakeSyncEnd) {
    return feedEditor(bytes, context);
  }
  let start = 0;
  let painted = false;
  for (const [at, last] of syncBoundaries(bytes)) {
    const held = screen.isSynchronizing;
    feedRange(screen, bytes, start, at);
    const update = screen.takeSyncEnd(last);
    if (update === undefined) {
      screen.feed(bytes.subarray(at, at + 1));
      if (held && !screen.isSynchronizing) {
        feedRange(screen, bytes, at + 1);
        return;
      }
    } else {
      painted = feedEditor(update, context) || painted;
    }
    start = at + 1;
  }
  if (screen.isSynchronizing) {
    feedRange(screen, bytes, start);
    return;
  }
  return (start < bytes.length && feedEditor(bytes.subarray(start), context)) || painted;
}

function paintTerminal(connection: TerminalOwner, screen: Screen, bytes: Uint8Array): boolean | undefined {
  const { keyboard } = connection;
  let previous: string | undefined;
  if (keyboard.waitingForEditor() && !connection.address) {
    previous = screen.committedFrame();
  }
  const painted = feedTerminal(bytes, { screen, previous, ui: keyboard.ui });
  const replies = screen.takeReplies();
  if (connection.term) {
    for (
      let i = replies.indexOf(syncAnswer);
      i >= 0;
      i = replies.indexOf(syncAnswer, i + syncAnswer.length)
    ) {
      connection.put(syncAnswer);
    }
  }
  if (painted === undefined || screen.isSynchronizing) {
    return;
  }
  return painted === true || editorChanged(previous, screen.frame(), keyboard.ui);
}

export { paintTerminal };
