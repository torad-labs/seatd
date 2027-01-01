import { required } from "../../stream/operation-value.policy.ts";
import { defaultTerminal, type TerminalProfile } from "./agy-terminal-profile.policy.ts";

const digest = (text: string): string => new Bun.CryptoHasher("sha256").update(text).digest("hex");

/** Whether a row is the editor with nothing typed in it: the bare prompt, or the prompt showing AGY's own hint. */
function emptyPrompt(row: string | undefined, ui: TerminalProfile): boolean {
  return row !== undefined && (row.trimEnd() === ui.labels.prompt || ui.patterns.hint.test(row.trimEnd()));
}
function promptOf(lines: string[], footer: string, ui: TerminalProfile): string | undefined {
  if (footer.includes(ui.labels.task) && lines.at(-1)?.trim() !== ui.labels.prompt) {
    const count = lines.length;
    while (ui.patterns.taskRow.test(lines.at(-1) ?? "")) {
      lines.pop();
    }
    if (lines.length === count || !ui.patterns.border.test(lines.pop() ?? "")) {
      return;
    }
  }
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
  const prompt = promptOf(lines, footer, ui);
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
/** The editor's rows between its borders, whatever it holds, and the row drawn above it. */
function editorRows(frame: string, ui: TerminalProfile): { rows: string[]; above: string } | undefined {
  const lines = frame.trimEnd().split("\n");
  lines.pop();
  if (!ui.patterns.border.test(lines.pop() ?? "")) {
    return;
  }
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
  return { rows, above: lines.at(-1) ?? "" };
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

export { digest, editor, editorRows, emptyPrompt, stoppedEditor, type View };
