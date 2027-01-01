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
  const match = ui.patterns.footer.exec(status);
  if (!(match && ui.patterns.border.test(lines.pop() ?? ""))) {
    return;
  }
  const prompt = promptOf(lines, footer, ui);
  if (prompt === undefined) {
    return;
  }
  return {
    draft: prompt.slice(ui.labels.prompt.length + 1),
    isIdle: match[1] === ui.labels.idle,
    isQueued: match[1] === ui.labels.queued,
    model: required(match[2]).trim(),
    effort: match[3],
  };
}
interface View {
  draft: string;
  isIdle: boolean;
  /** AGY's own footer says it holds messages queued. Which ones they are is AGY's to know. */
  isQueued: boolean;
  model: string;
  effort: string | undefined;
}

export { digest, editor, emptyPrompt, type View };
