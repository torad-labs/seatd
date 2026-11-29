import type { WorkspaceInputOptions, WorkspaceInputTarget } from "./workspace-input.types.ts";

const PANE_ACTIONS = new Set([
  "o",
  "O",
  "h",
  "j",
  "k",
  "l",
  "z",
  "%",
  '"',
  "!",
  "x",
  "&",
  "H",
  "J",
  "K",
  "L",
]);
interface WorkspaceActionOwner {
  readonly key: string;
  readonly target: WorkspaceInputTarget | undefined;
  readonly options: WorkspaceInputOptions;
}
/** Pane chords retain their initiating view; global commands survive its disappearance. */
function dispatchWorkspaceAction(input: WorkspaceActionOwner): "capture" | "continue" {
  const { key, target, options } = input;
  if (PANE_ACTIONS.has(key)) {
    const current = options.snapshot().panes.find((pane) => pane.paneId === target?.paneId);
    if (
      target === undefined ||
      current?.lifetime !== target.lifetime ||
      current.epoch !== target.epoch ||
      current.seat !== target.seat
    ) {
      return "continue";
    }
    options.focus(target.paneId);
  }
  return options.action(key, target);
}

export { dispatchWorkspaceAction };
