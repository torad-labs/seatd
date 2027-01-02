import type { AgyRoster } from "../../acp/acp.types.ts";
import { desktopModelOf } from "../../acp/acp-args.policy.ts";
import { required } from "../../stream/operation-value.policy.ts";
import { editor } from "./agy-editor.policy.ts";
import { defaultTerminal } from "./agy-terminal-profile.policy.ts";

const ALIAS_SUFFIX = /\[\d+[km]\]$/iu;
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
function footer(frame: string, ui = defaultTerminal): { name: string; effort: string } | undefined {
  const match = ui.patterns.modelFooter.exec(frame.trimEnd().split("\n").at(-1) ?? "");
  if (match) {
    return { name: required(match[1]).trim(), effort: required(match[2]) };
  }
  return undefined;
}
function idle(frame: string, ui = defaultTerminal): boolean {
  if (!footer(frame, ui)) {
    return false;
  }
  const panel = frame.trimEnd().split("\n");
  const help = panel.pop() ?? "";

  if (!ui.patterns.border.test(panel.pop() ?? "")) {
    return false;
  }
  // With active commands the TUI draws a task list *under* the editor.
  // Its entries are live output, never the draft or the selected model.
  if (help.includes(ui.labels.task) && panel.at(-1)?.trim() !== ui.labels.prompt) {
    const size = panel.length;
    while (ui.patterns.taskRow.test(panel.at(-1) ?? "")) {
      panel.pop();
    }
    if (panel.length === size || !ui.patterns.border.test(panel.pop() ?? "")) {
      return false;
    }
  }
  return panel.at(-1)?.trimEnd() === ui.labels.prompt;
}
// This is a transport address, not a claim that the conversation ended.
// AGY also presents this empty command editor beneath a live task panel.
function pickerEditor(
  frame: string,
  ui = defaultTerminal,
): { name: string; effort: string | undefined } | undefined {
  const view = editor(frame, [], ui);
  if (view && !view.draft) {
    return { name: view.model, effort: view.effort };
  }
  if (idle(frame, ui)) {
    return footer(frame, ui);
  }
  return undefined;
}

function localPickerMenu(frame: string, ui = defaultTerminal): boolean {
  const lines = frame.trimEnd().split("\n");
  // The highlighted suggestion may have the same prefix as the editor. It is not
  // the draft. Both the exact editor and AGY's local help must be on
  // this surface. Never press Return on the basis of the draft alone.
  const suggestion = (v: string): boolean => {
    const text = v.trim().replace(ui.patterns.prompt, "");
    return (
      text === ui.labels.help ||
      (text.startsWith(`${ui.keys.picker} `) &&
        text.slice(ui.keys.picker.length + 1).trim() === ui.labels.help)
    );
  };
  const prompt = lines.findLastIndex((v) => v.startsWith(ui.labels.prompt) && !suggestion(v));
  if (prompt < 0 || lines[prompt] !== `${ui.labels.prompt} ${ui.keys.picker}`) {
    return false;
  }
  const previous = lines
    .slice(0, prompt)
    .findLastIndex((v) => v.startsWith(ui.labels.prompt) && !suggestion(v));
  // A help string embedded in older model or tool output is not a
  // command completion. It must belong to this prompt surface.
  const start = Math.max(
    previous + 1,
    lines.slice(0, prompt).findLastIndex((v) => ui.patterns.border.test(v)) + 1,
  );
  return lines.slice(start).some(suggestion);
}
// The built-in keyboard caption also appears in lowercase. Custom
// labels remain exact, including their capitalization.
function hasHint(menu: string, hint: string, original: string): boolean {
  return menu.includes(hint) || (hint === original && menu.includes(original.toLowerCase()));
}

// Never press Return on text in an unrecognized screen. The menu and the highlighted
// entry must be present on this redraw. No model name is ever typed into a prompt.
function selection(frame: string, target: Pick, ui = defaultTerminal): string | undefined {
  const menu = frame.slice(frame.lastIndexOf(`\n${ui.labels.selector}\n`));
  const defaults = defaultTerminal.labels;
  if (
    !(
      hasHint(menu, ui.labels.select, defaults.select) &&
      hasHint(menu, ui.labels.effortKeys, defaults.effortKeys)
    )
  ) {
    return;
  }
  const rows = menu
    .split("\n")
    .slice(2)
    .filter((s) => ui.patterns.modelRow.test(s) && !s.trimStart().startsWith(ui.labels.effort));
  const selected = rows.findIndex((s) => s.startsWith(ui.labels.highlight));
  const index = rows.findIndex(
    (s) => s.slice(ui.labels.highlight.length).replace(ui.patterns.currentModel, "").trim() === target.label,
  );
  if (index < 0 || selected < 0) {
    return;
  }
  if (index !== selected) {
    if (index > selected) {
      return ui.keys.down;
    }
    return ui.keys.up;
  }
  const lines = menu.split("\n");
  const k = lines.findIndex((s) => s.includes(ui.labels.effort) && s.includes(ui.labels.marker));
  const labels = lines[k + 1]?.trim().split(SPACE) ?? [];
  let at: number;
  if (k < 0) {
    at = -1;
  } else {
    at = required(lines[k]).indexOf(ui.labels.marker);
  }
  const pos = lines[k + 1]?.indexOf(target.effort) ?? -1;
  if (!labels.includes(target.effort) || at < 0 || pos < 0) {
    return;
  }
  if (at < pos) {
    return ui.keys.right;
  }
  if (at >= pos + target.effort.length) {
    return ui.keys.left;
  }
  return ui.keys.submit;
}

export type { Pick, PickerPhase };
export { footer, idle, localPickerMenu, pickerEditor, pickFor, selection };
