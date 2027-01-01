import type { AgyRoster } from "../../acp/acp.types.ts";
import { desktopModelOf } from "../../acp/acp-args.policy.ts";
import { required } from "../../stream/operation-value.policy.ts";
import { editor, emptyPrompt } from "./agy-editor.policy.ts";
import { defaultTerminal } from "./agy-terminal-profile.policy.ts";

const ALIAS_SUFFIX = /\[\d+[km]\]$/iu;

/** A model by the whole name AGY lists for it, with the effort that name holds: none for a model without efforts. */
interface Pick {
  model: string;
  label: string;
  effort: string;
}

/** The effort a model has that is nearest to the one in use. Some models have none to choose. */
function nearest(effort: string, efforts: readonly string[]): string | undefined {
  const order = ["minimal", "low", "medium", "high", "xhigh", "max"];
  const away = (one: string): number => Math.abs(order.indexOf(one) - order.indexOf(effort));
  return efforts.toSorted((one, other) => away(one) - away(other))[0];
}

/** The model Desktop names, AGY's own name for it, or the one its footer shows, at the effort nearest the one asked. */
function pickFor(model: string, prefix: string, roster: AgyRoster, effort: string): Pick | undefined {
  const alias = model.replace(ALIAS_SUFFIX, "");
  const rows = roster.models.filter((row) =>
    [row.id, row.label, desktopModelOf(row.id, prefix)].includes(alias),
  );
  const [entry] = rows;
  if (!entry || rows.length !== 1) {
    return undefined;
  }
  const chosen = nearest(effort, entry.efforts);
  if (chosen === undefined) {
    return { model: entry.id, label: entry.label, effort: "" };
  }
  return { model: `${entry.id}-${chosen}`, label: entry.label, effort: chosen };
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
  return emptyPrompt(panel.at(-1), ui);
}
// This is a transport address, not a claim that the conversation ended.
// AGY also presents this empty command editor beneath a live task panel.
function pickerEditor(
  frame: string,
  ui = defaultTerminal,
): { name: string; effort: string | undefined } | undefined {
  const view = editor(frame, ui);
  if (view && !view.draft) {
    return { name: view.model, effort: view.effort };
  }
  if (idle(frame, ui)) {
    return footer(frame, ui);
  }
  return undefined;
}

export { footer, idle, pickerEditor, pickFor };
