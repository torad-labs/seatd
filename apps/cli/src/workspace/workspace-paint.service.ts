import type { Workspace } from "@seatd/protocol/workspace.types";
import type { WorkspaceGeometry } from "@seatd/protocol/workspace-geometry";
import type { ScreenCursor } from "@seatd/screen-engine/rio-screen.types";
import type { TerminalDimensions, TtyPort } from "../adapters/tty/tty.adapter.ts";
import { escapeControls } from "../cli/terminal-safe.policy.ts";
import type { WorkspacePaneView } from "./workspace-pane.service.ts";
import { finishWorkspacePaint, paintWorkspacePane } from "./workspace-pane-paint.policy.ts";
import { panesOf, type WorkspaceSelection, windowOf } from "./workspace-view.policy.ts";

interface WorkspacePaintOptions {
  readonly tty: TtyPort;
  readonly size: TerminalDimensions;
  readonly workspace: Workspace;
  readonly selection: WorkspaceSelection;
  readonly geometry: WorkspaceGeometry;
  readonly views: ReadonlyMap<string, WorkspacePaneView>;
  readonly isReadOnly: boolean;
  readonly notice: string;
  readonly prompt: string | undefined;
  readonly isHelp: boolean;
}
const HELP = [
  "Workspace keys (after your detach prefix, normally C-a)",
  "d Detach; ? Help; o/O Next/previous pane; h/j/k/l Directional focus",
  "n/p Next/previous window; 1..8 Window; z Zoom/focused pane",
  '% Split right with existing seat; " Split below with existing seat',
  "! Launch new program (literal JSON argv); c New window with existing seat",
  "H/L Resize horizontal split; K/J Resize vertical split",
  "s Save layout; r Restore layout; x Remove pane; & Close window",
  "Pane/window removal keeps programs running. Use seatd stop SEAT to stop one.",
  "Use seatd workspace --help for scriptable commands and exact pane IDs.",
  "Escape closes this help or cancels a prompt. Watch can navigate and zoom.",
];
const CSI = "\u001b[";
const MIN_TERMINAL_ROWS = 4;
const NON_ASCII = /[^\x20-\x7e]/gu;
const NO_MOUSE = `${CSI}?9;1000;1002;1003l`;
const PROMPT_MODES = `${NO_MOUSE}${CSI}?1004l${CSI}?2004h`;
function label(text: string, cols: number): string {
  return escapeControls(text).replaceAll(NON_ASCII, "?").slice(0, cols);
}
function line(input: { readonly text: string; readonly row: number; readonly cols: number }): string {
  return `${CSI}${input.row};1H${CSI}0m${label(input.text, input.cols).padEnd(input.cols)}`;
}
function windowLabel(
  window: Workspace["windows"][number],
  input: { readonly selected: string; readonly index: number },
): string {
  const text = `${input.index + 1}:${window.name}`;
  if (window.id === input.selected) {
    return `[${text}]`;
  }
  return text;
}
function header(options: WorkspacePaintOptions): string {
  const tabs = options.workspace.windows
    .map((candidate, index) => windowLabel(candidate, { selected: options.selection.windowId, index }))
    .join(" ");
  let mode = "Control";
  if (options.isReadOnly) {
    mode = "Watch";
  }
  return line({ text: `${options.workspace.name} | ${tabs} | ${mode}`, row: 1, cols: options.size.cols });
}
function footer(options: WorkspacePaintOptions): string {
  const window = windowOf(options.workspace, options.selection);
  const panes = panesOf(window.root)
    .map((pane) => {
      if (pane.id === options.selection.paneId) {
        return `>${pane.seat}`;
      }
      return pane.seat;
    })
    .join(" | ");
  let compact = "";
  if (options.geometry.isCompact) {
    compact = "[focused view] ";
  }
  let text = options.notice || `${compact}${panes} Prefix ? Help; Prefix d Detach`;
  if (options.prompt !== undefined) {
    text = options.prompt;
  }
  if (options.size.rows < MIN_TERMINAL_ROWS) {
    text = "Resize terminal to at least 4 rows. Prefix d detaches.";
  }
  return line({ text, row: options.size.rows, cols: options.size.cols });
}
function dividers(geometry: WorkspaceGeometry): string {
  let bytes = "";
  for (const divider of geometry.dividers) {
    let glyph = "-";
    if (divider.axis === "horizontal") {
      glyph = "|";
    }
    for (let row = 0; row < divider.rows; row += 1) {
      bytes += `${CSI}${divider.y + row + 2};${divider.x + 1}H${CSI}0;38;5;244m${glyph.repeat(divider.cols)}${CSI}0m`;
    }
  }
  return bytes;
}
function helpText(options: WorkspacePaintOptions): string {
  let bytes = "";
  if (options.isHelp) {
    const lines = HELP.slice(0, options.size.rows - 2);
    for (const [index, text] of lines.entries()) {
      bytes += line({ text, row: index + 2, cols: options.size.cols });
    }
  }
  return bytes;
}
function panePaint(
  view: WorkspacePaneView,
  options: WorkspacePaintOptions,
): { readonly bytes: string; readonly cursor: ScreenCursor | undefined } {
  const { rect } = view;
  let marker = " ";
  let color = `${CSI}0;38;5;244m`;
  if (rect.paneId === options.selection.paneId) {
    marker = ">";
    color = `${CSI}0;38;5;214m`;
  }
  const paneLabel = `${CSI}${rect.y + 1};${rect.x + 1}H${color}${label(`${marker} ${rect.seat} | ${view.activity}`, rect.cols).padEnd(rect.cols)}${CSI}0m`;
  const painted = paintWorkspacePane({
    pane: { col: rect.x, row: rect.y + 1, cols: rect.cols, rows: rect.rows },
    terminal: options.size,
    screen: {
      cells: view.screen.cells(),
      cursor: view.screen.cursor(),
      isCursorVisible: view.screen.mode().isCursorVisible,
    },
    isFocused: rect.paneId === options.selection.paneId,
  });
  if (view.error !== undefined) {
    return {
      bytes: `${paneLabel}${painted.bytes}${CSI}${rect.y + 2};${rect.x + 1}H${CSI}0;31m${label(view.error, rect.cols)}${CSI}0m`,
      cursor: undefined,
    };
  }
  return { ...painted, bytes: paneLabel + painted.bytes };
}
function inputModes(options: WorkspacePaintOptions): string {
  if (options.isHelp || options.prompt !== undefined) {
    return PROMPT_MODES;
  }
  const active = options.views.get(options.selection.paneId);
  if (active === undefined || active.error !== undefined) {
    return PROMPT_MODES;
  }
  return active.screen.inputModes();
}
/** The single writer owns physical modes and publishes input only after actual output receipt. */
async function paintWorkspace(options: WorkspacePaintOptions): Promise<void> {
  const snapshots = [...options.views.values()].map((view) => ({ view, generation: view.paintGeneration }));
  for (const { view } of snapshots) {
    view.isReady = false;
  }
  let bytes = `${CSI}?7l${CSI}?25l${NO_MOUSE}${header(options)}`;
  let cursor: ScreenCursor | undefined;
  for (const { view } of snapshots) {
    const painted = panePaint(view, options);
    bytes += painted.bytes;
    cursor ??= painted.cursor;
  }
  bytes += dividers(options.geometry) + helpText(options) + footer(options);
  if (options.isHelp || options.prompt !== undefined) {
    cursor = undefined;
  }
  // Receive SGR reports; route into each program's canonical encoding after receipt.
  bytes += `${inputModes(options)}${CSI}?2004h${CSI}?1005l${CSI}?1006h${finishWorkspacePaint(cursor)}`;
  options.tty.writeSegment(bytes);
  await options.tty.drained();
  if (options.isHelp || options.prompt !== undefined) {
    return;
  }
  for (const { view, generation } of snapshots) {
    view.markDrained(generation);
  }
}

export { paintWorkspace };
