import { required } from "../../stream/operation-value.policy.ts";
import { defaultTerminal, type TerminalProfile } from "./agy-terminal-profile.policy.ts";

const digest = (text: string): string => new Bun.CryptoHasher("sha256").update(text).digest("hex");

/** Whether a row is the editor with nothing typed in it: the bare prompt, or the prompt showing AGY's own hint. */
function emptyPrompt(row: string | undefined, ui: TerminalProfile): boolean {
  return row !== undefined && (row.trimEnd() === ui.labels.prompt || ui.patterns.hint.test(row.trimEnd()));
}
/** Takes off the list AGY draws under its editor while commands or agents of its own run, and the border over it. */
function dropWork(lines: string[], ui: TerminalProfile): void {
  const start = lines.findLastIndex((line) => !ui.patterns.taskRow.test(line));
  if (start >= 0 && start < lines.length - 1 && ui.patterns.border.test(lines[start] ?? "")) {
    lines.length = start;
  }
}
/** Whether AGY's footer counts commands or agents of its own that still run. */
function hasWork(frame: string, ui = defaultTerminal): boolean {
  const footer = frame.trimEnd().split("\n").at(-1)?.trimStart() ?? "";
  return ui.patterns.badge.test(footer) || ui.patterns.taskCount.test(footer);
}
function promptOf(lines: string[], ui: TerminalProfile): string | undefined {
  dropWork(lines, ui);
  let prompt = lines.pop();
  if (emptyPrompt(prompt, ui)) {
    // AGY's hint in an empty editor is its own text, never a draft.
    ({ prompt } = ui.labels);
  }
  if (
    !prompt ||
    (prompt !== ui.labels.prompt && !prompt.startsWith(`${ui.labels.prompt} `)) ||
    !ui.patterns.border.test(lines.pop() ?? "")
  ) {
    return;
  }
  return prompt;
}
// Parse the live editor from its lower border, never from tool output or history.
// Unknown key maps, overlays and hidden or truncated rows fail closed.
function editor(frame: string, ui = defaultTerminal): View | undefined {
  const lines = frame.trimEnd().split("\n");
  const footer = lines.pop()?.trimStart() ?? "";
  // Background task badges can follow the model or precede the editor hint.
  const status = footer.replace(ui.patterns.badge, "").replace(ui.patterns.taskCount, "");
  const match = ui.patterns.footer.exec(status)?.groups;
  if (!(match && ui.patterns.border.test(lines.pop() ?? ""))) {
    return;
  }
  const prompt = promptOf(lines, ui);
  if (prompt === undefined) {
    return;
  }
  return {
    draft: prompt.slice(ui.labels.prompt.length + 1),
    isIdle: match.status === ui.labels.idle,
    isQueued: match.status === ui.labels.queued,
    mode: match.mode?.trim(),
    model: required(match.model).trim(),
    effort: match.effort,
  };
}
/** The row over the editor. An agent's question stands in a box between the two. */
function aboveEditor(lines: string[], ui: TerminalProfile): string {
  const count = lines.length;
  while (ui.patterns.boxed.test(lines.at(-1) ?? "")) {
    lines.pop();
  }
  while (lines.length < count && lines.at(-1)?.trim() === "") {
    lines.pop();
  }
  return lines.at(-1) ?? "";
}
/** The editor's rows between its borders, whatever it holds, and the row drawn above it. */
function editorRows(frame: string, ui: TerminalProfile): { rows: string[]; above: string } | undefined {
  const lines = frame.trimEnd().split("\n");
  lines.pop();
  if (!ui.patterns.border.test(lines.pop() ?? "")) {
    return;
  }
  dropWork(lines, ui);
  const rows: string[] = [];
  while (lines.length > 0 && !ui.patterns.border.test(lines.at(-1) ?? "")) {
    rows.unshift(lines.pop() ?? "");
  }
  lines.pop();
  const [first] = rows;
  if (
    first === undefined ||
    !(first.trimEnd() === ui.labels.prompt || first.startsWith(`${ui.labels.prompt} `))
  ) {
    return;
  }
  return { rows, above: aboveEditor(lines, ui) };
}
/**
 * What AGY's editor says of a Stop typed as its own key. Its notice sits in the row above the editor until AGY takes
 * its next input. Under it the editor holds "text", what AGY put back: the messages it had queued. Or it is "empty".
 * With no notice, an idle empty editor says "none": the key stopped nothing. An empty editor counts only once the
 * footer is idle again, since AGY draws the footer last. Any other screen says nothing yet.
 */
function stoppedEditor(frame: string, ui = defaultTerminal): "text" | "empty" | "none" | undefined {
  const shown = editorRows(frame, ui);
  if (!shown) {
    return;
  }
  const hasNotice = shown.above.includes(ui.labels.stopped);
  if (shown.rows.length > 1 || !emptyPrompt(shown.rows[0], ui)) {
    if (hasNotice) {
      return "text";
    }
    return;
  }
  if (editor(frame, ui)?.isIdle !== true) {
    return;
  }
  if (hasNotice) {
    return "empty";
  }
  return "none";
}
interface View {
  draft: string;
  isIdle: boolean;
  /** AGY's own footer says it holds messages queued. Which ones they are is AGY's to know. */
  isQueued: boolean;
  /** The mode AGY names beside its model. It names none in its usual mode. */
  mode: string | undefined;
  model: string;
  effort: string | undefined;
}

export { digest, dropWork, editor, editorRows, emptyPrompt, hasWork, stoppedEditor, type View };
