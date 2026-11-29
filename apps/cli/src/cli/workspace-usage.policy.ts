/**
 * What `seatd help workspace` and `seatd workspace --help` say: the family's synopsis, each action's synopsis and
 * what it does, and the notes after them. The help view draws them as it draws every command (help-view.policy.ts).
 */

/** The workspace family's synopsis, its name first, and what it does. */
export const WORKSPACE_USAGE_LINE: readonly [synopsis: string, summary: string] = [
  "workspace <action> [arguments]",
  "saved windows and panes; run seatd workspace --help",
];

/** Each workspace action's synopsis, its name first, and what it does, in the order help lists them. */
export const WORKSPACE_ACTIONS: readonly (readonly [synopsis: string, summary: string])[] = [
  ["list", "the saved workspaces, each window and how many panes it has"],
  [
    "show <workspace>",
    "each window's panes drawn as boxes, then the ids of every window, pane and split, and the saved layouts",
  ],
  [
    "create <name> <seat> [--window <name>]",
    "save a workspace whose first window shows a seat that already runs",
  ],
  ["rename <workspace> <name>", "rename the workspace"],
  ["delete <workspace>", "delete the workspace; its programs keep running"],
  ["window-new <workspace> <name> <seat>", "open a window that shows a seat that already runs"],
  [
    "window-launch <workspace> <name> <seat> [--cwd <path>] -- <command> [<argument> ...]",
    "launch a seat and open a window that shows it",
  ],
  ["window-rename <workspace> <window> <name>", "rename a window"],
  ["window-close <workspace> <window>", "close a window; its programs keep running"],
  [
    "pane-split <workspace> <pane> <seat> [--axis horizontal|vertical] [--ratio 0.5]",
    "split a pane, and show a seat that already runs in the new half",
  ],
  [
    "pane-launch <workspace> <pane> <seat> [--axis horizontal|vertical] [--ratio 0.5] [--cwd <path>] -- <command> [<argument> ...]",
    "launch a seat, and show it in a new half split from a pane",
  ],
  ["pane-resize <workspace> <split> <ratio>", "move a split's divider to the ratio"],
  ["pane-close <workspace> <pane>", "close a pane; its program keeps running"],
  ["layout-save <workspace> <name>", "save the windows as a named layout"],
  ["layout-restore <workspace> <name>", "bring back a saved layout; programs keep running"],
  ["layout-delete <workspace> <name>", "delete a saved layout; programs keep running"],
  [
    "attach <workspace> [--window <id-or-name>] [--pane <id-or-seat>] [--read-only]",
    "show the workspace in this terminal, its panes side by side",
  ],
];

/** What holds for every workspace action, after the list of them. */
export const WORKSPACE_NOTES: readonly string[] = [
  "Workspace names or ids are accepted. Pane and split ids appear in show.",
  "Launch arguments are literal argv. Launches are saved for restart and reboot recovery.",
  "Attach: C-a ? help; C-a d detach; C-a o next pane; C-a n next window. Each viewer keeps its own selection and geometry. Watch never types or changes layouts.",
];
