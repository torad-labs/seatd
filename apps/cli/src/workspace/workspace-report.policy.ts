import type { Workspace, WorkspaceSummary } from "@seatd/protocol/workspace.types";
import type { CliFailure } from "../cli/exit-codes.policy.ts";
import { headingLine, markLine, tableLines } from "../style/blocks.policy.ts";
import { glyphsOf } from "../style/glyphs.policy.ts";
import type { Look } from "../style/look.policy.ts";
import { toned } from "../style/paint.policy.ts";
import type { Block, Line } from "../style/rich-line.types.ts";
import { actionBlock, named } from "../views/action-view.policy.ts";
import { countText } from "../views/count-text.policy.ts";
import type { WorkspaceCommand } from "./workspace-command.policy.ts";
import { windowDiagram } from "./workspace-diagram.policy.ts";
import { panesOf } from "./workspace-view.policy.ts";

/** How wide a diagram is drawn where nothing says how wide the output is. */
const DEFAULT_WIDTH = 80;

function appendSplits(lines: string[], node: Workspace["windows"][number]["root"]): void {
  if (node.kind === "pane") {
    return;
  }
  lines.push(`    split ${node.id}: ${node.axis} ${node.ratio}`);
  appendSplits(lines, node.first);
  appendSplits(lines, node.second);
}

function describeWorkspace(workspace: Workspace): string {
  const lines = [`${workspace.name} (${workspace.id}) revision ${workspace.revision}`];
  for (const window of workspace.windows) {
    lines.push(`  window ${window.name} (${window.id})`);
    for (const pane of panesOf(window.root)) {
      lines.push(`    pane ${pane.id}: ${pane.seat}`);
    }
    appendSplits(lines, window.root);
  }
  const layoutNames = workspace.layouts.map((layout) => layout.name).join(", ");
  let layoutsLabel = "none";
  if (layoutNames.length > 0) {
    layoutsLabel = layoutNames;
  }
  lines.push(`  layouts: ${layoutsLabel}`);
  return lines.join("\n");
}

/** The workspace's name, emphasized, then its id and revision, dimmed. */
function workspaceHead(workspace: WorkspaceSummary | Workspace, look: Look): Line {
  const { dot } = glyphsOf(look);
  return [named(workspace.name), toned("dim", ` (${workspace.id}) ${dot} revision ${workspace.revision}`)];
}

/** What the action did, in the words of its line, from what the command named. */
function doneText(command: WorkspaceCommand): Line {
  const [first = "", second = "", third = ""] = command.operands;
  const lines: Readonly<Record<string, Line>> = {
    create: [
      "created workspace ",
      named(first),
      ` with window ${command.flags.get("--window") ?? "main"} on ${second}`,
    ],
    rename: ["renamed workspace ", named(first), ` to ${second}`],
    delete: ["deleted workspace ", named(first), toned("dim", "; its programs keep running")],
    "window-new": ["opened window ", named(second), ` in ${first} on ${third}`],
    "window-launch": ["launched ", named(third), ` in a new window ${second} of ${first}`],
    "window-rename": ["renamed window ", named(second), ` of ${first} to ${third}`],
    "window-close": [
      "closed window ",
      named(second),
      ` of ${first}`,
      toned("dim", "; its programs keep running"),
    ],
    "pane-split": ["split pane ", named(second), ` of ${first} for ${third}`],
    "pane-launch": ["launched ", named(third), ` in a new pane of ${first}`],
    "pane-resize": ["resized split ", named(second), ` of ${first} to ${third}`],
    "pane-close": [
      "closed pane ",
      named(second),
      ` of ${first}`,
      toned("dim", "; its program keeps running"),
    ],
    "layout-save": ["saved layout ", named(second), ` of ${first}`],
    "layout-restore": ["restored layout ", named(second), ` of ${first}`],
    "layout-delete": ["deleted layout ", named(second), ` of ${first}`],
  };
  return lines[command.action] ?? [`${command.action} `, named(first)];
}

/**
 * Each saved workspace, and under it each of its windows with how many panes it has. A workspace that could not be
 * read whole, as one deleted since it was listed, shows how many windows the list said it had.
 */
export function workspaceListBlock(input: {
  readonly summaries: readonly WorkspaceSummary[];
  readonly found: ReadonlyMap<string, Workspace>;
  readonly look: Look;
}): Block {
  const { summaries, found, look } = input;
  if (summaries.length === 0) {
    return [["No workspaces. Create one with seatd workspace create NAME SEAT."]];
  }
  return summaries.flatMap((summary): Line[] => {
    const workspace = found.get(summary.id);
    if (workspace === undefined) {
      return [workspaceHead(summary, look), ["  ", toned("dim", countText(summary.windowCount, "window"))]];
    }
    const rows = workspace.windows.map((window) => [
      toned("accent", window.name),
      countText(panesOf(window.root).length, "pane"),
    ]);
    return [workspaceHead(summary, look), ...tableLines({ rows, indent: "  " })];
  });
}

/**
 * Each window's layout as a diagram of boxes as wide as the output, or as COLUMNS says, else 80; then the ids of
 * every window, pane and split, and the saved layouts, as `show` has always listed them, each line cut to the
 * width as every styled line is; `--json` carries every id whole.
 */
export function workspaceShowBlock(input: {
  readonly workspace: Workspace;
  readonly activities: ReadonlyMap<string, string>;
  readonly look: Look;
}): Block {
  const { workspace, activities, look } = input;
  const width = look.width ?? DEFAULT_WIDTH;
  const windows = workspace.windows.flatMap((window): Line[] => [
    headingLine(`window ${window.name}`),
    ...windowDiagram({ window, activities, width, look }),
  ]);
  const ids = describeWorkspace(workspace)
    .split("\n")
    .map((line): Line => [line]);
  const head: Line = [
    named(workspace.name),
    toned("dim", ` ${glyphsOf(look).dot} revision ${workspace.revision}`),
  ];
  return [head, ...windows, headingLine("ids"), ...ids];
}

/** A workspace action done: its line, and the revision the workspace is at now when the reply carries it. */
export function workspaceDoneBlock(input: {
  readonly command: WorkspaceCommand;
  readonly workspace: Workspace | undefined;
  readonly look: Look;
}): Block {
  const { command, workspace, look } = input;
  if (workspace === undefined) {
    return actionBlock({ look, text: doneText(command) });
  }
  return actionBlock({
    look,
    text: doneText(command),
    fields: [{ label: "revision", value: [String(workspace.revision)] }],
  });
}

/**
 * A workspace action refused: a cross, what was asked and why it was refused, then the code and exit code, and the
 * next step when the failure names one.
 */
export function workspaceRefusalBlock(input: {
  readonly command: WorkspaceCommand;
  readonly failure: CliFailure;
  readonly look: Look;
}): Block {
  const { command, failure, look } = input;
  const asked = ["seatd workspace", command.action, command.operands[0]].filter((word) => word !== undefined);
  const block: Line[] = [
    markLine({ look, isDone: false, text: [named(asked.join(" ")), `: ${failure.reason}`] }),
    ["  ", toned("dim", `${failure.error} ${glyphsOf(look).dot} exit ${failure.exitCode}`)],
  ];
  if (failure.hint !== undefined) {
    block.push(["  ", toned("accent", `${glyphsOf(look).arrow} ${failure.hint}`)]);
  }
  return block;
}
