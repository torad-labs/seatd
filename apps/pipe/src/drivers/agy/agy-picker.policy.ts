import type { AgyRoster } from "../../acp/acp.types.ts";
import { desktopModelOf } from "../../acp/acp-args.policy.ts";
import { required } from "../../stream/operation-value.policy.ts";
import { editor } from "./agy-editor.policy.ts";

const ALIAS_SUFFIX = /\[\d+[km]\]$/iu;
const MODEL_FOOTER =
  /\? for shortcuts\s+(?<model>[^·\n]+?)\s*·\s*(?<effort>low|medium|high|xhigh|max|minimal)\b/u;
const BORDER = /^─+$/u;
const TASK_ROW = /^\s*● \[\d+:\d+:\d+\] /u;
const PROMPT = /^>\s*/u;
const MODEL_ROW = /^[> ] [A-Z]/u;
const CURRENT_MODEL = /\s+\(current\)\s*$/u;
const SPACE = /\s+/u;

interface Pick {
  model: string;
  label: string;
  effort: string;
}
type PickerPhase = "gesture" | "options" | "commit";

function pickFor(model: string, prefix: string, roster: AgyRoster, effort: string): Pick | undefined {
  const alias = model.replace(ALIAS_SUFFIX, "");
  const rows = roster.models.filter((row) => row.id === alias || desktopModelOf(row.id, prefix) === alias);
  const [entry] = rows;
  if (!entry || rows.length !== 1 || !entry.efforts.includes(effort)) {
    return undefined;
  }
  return { model: entry.id, label: entry.label, effort };
}
function footer(frame: string): { name: string; effort: string } | undefined {
  const match = MODEL_FOOTER.exec(frame.trimEnd().split("\n").at(-1) ?? "");
  if (match) {
    return { name: required(match[1]).trim(), effort: required(match[2]) };
  }
  return undefined;
}
function idle(frame: string): boolean {
  if (!footer(frame)) {
    return false;
  }
  const panel = frame.trimEnd().split("\n");
  const help = panel.pop() ?? "";
  if (!BORDER.test(panel.pop() ?? "")) {
    return false;
  }
  // With active commands the TUI draws a task list *under* the editor.
  // Its entries are live output, never the draft or the selected model.
  if (help.includes("task(s)") && panel.at(-1)?.trim() !== ">") {
    const size = panel.length;
    while (TASK_ROW.test(panel.at(-1) ?? "")) {
      panel.pop();
    }
    if (panel.length === size || !BORDER.test(panel.pop() ?? "")) {
      return false;
    }
  }
  return panel.at(-1)?.trimEnd() === ">";
}
// This is a transport address, not a claim that the conversation ended.
// AGY also presents this empty command editor beneath a live task panel.
function pickerEditor(frame: string): { name: string; effort: string | undefined } | undefined {
  const view = editor(frame);
  if (view && !view.draft) {
    return { name: view.model, effort: view.effort };
  }
  if (idle(frame)) {
    return footer(frame);
  }
  return undefined;
}
const help = "Set a model, or run a single prompt on another model";
function localPickerMenu(frame: string): boolean {
  const lines = frame.trimEnd().split("\n");
  // The highlighted suggestion can itself begin with ">". It is not
  // the draft. Both the exact editor and AGY's local help must be on
  // this surface. Never press Return on the basis of the draft alone.
  const suggestion = (v: string): boolean => {
    const text = v.trim().replace(PROMPT, "");
    return text === help || (text.startsWith("/model ") && text.slice("/model ".length).trim() === help);
  };
  const prompt = lines.findLastIndex((v) => v.startsWith(">") && !suggestion(v));
  if (prompt < 0 || lines[prompt] !== "> /model") {
    return false;
  }
  const previous = lines.slice(0, prompt).findLastIndex((v) => v.startsWith(">") && !suggestion(v));
  // A help string embedded in older model or tool output is not a
  // command completion. It must belong to this prompt surface.
  const start = Math.max(previous + 1, lines.slice(0, prompt).findLastIndex((v) => BORDER.test(v)) + 1);
  return lines.slice(start).some(suggestion);
}
// Never press Return on text in an unrecognized screen. The menu and the highlighted
// entry must be present on this redraw. No model name is ever typed into a prompt.
function selection(frame: string, target: Pick): string | undefined {
  const menu = frame.slice(frame.lastIndexOf("\nSwitch Model\n"));
  if (!(menu.includes("enter Select") && menu.includes("←/→ Effort"))) {
    return;
  }
  const rows = menu
    .split("\n")
    .slice(2)
    .filter((s) => MODEL_ROW.test(s) && !s.trimStart().startsWith("Effort"));
  const selected = rows.findIndex((s) => s.startsWith("> "));
  const index = rows.findIndex((s) => s.slice(2).replace(CURRENT_MODEL, "").trim() === target.label);
  if (index < 0 || selected < 0) {
    return;
  }
  if (index !== selected) {
    if (index > selected) {
      return "\x1b[B";
    }
    return "\x1b[A";
  }
  const lines = menu.split("\n");
  const k = lines.findIndex((s) => s.includes("Effort") && s.includes("◉"));
  const labels = lines[k + 1]?.trim().split(SPACE) ?? [];
  let at: number;
  if (k < 0) {
    at = -1;
  } else {
    at = required(lines[k]).indexOf("◉");
  }
  const pos = lines[k + 1]?.indexOf(target.effort) ?? -1;
  if (!labels.includes(target.effort) || at < 0 || pos < 0) {
    return;
  }
  if (at < pos) {
    return "\x1b[C";
  }
  if (at >= pos + target.effort.length) {
    return "\x1b[D";
  }
  return "\r";
}

export type { Pick, PickerPhase };
export { footer, idle, localPickerMenu, pickerEditor, pickFor, selection };
