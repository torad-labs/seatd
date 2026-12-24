import { expect, test } from "bun:test";
import { target } from "./_workspace-input.ts";
import { dispatchWorkspaceAction } from "./workspace-action-owner.policy.ts";
import type { WorkspaceInputOptions } from "./workspace-input.types.ts";

test("pane actions retain the original view and globals survive removed or replaced owners", () => {
  const original = target("left");
  const right = target("right");
  let panes = [original, right];
  const actions: string[] = [];
  const focused: string[] = [];
  const options: WorkspaceInputOptions = {
    prefix: "\u0001",
    snapshot: () => ({ focused: right, panes }),
    send: () => undefined,
    focus: (paneId: string): void => {
      focused.push(paneId);
    },
    action: (key: string): "continue" => {
      actions.push(key);
      return "continue";
    },
  };
  for (const key of ["o", "O", "h", "j", "k", "l", "z", "%", '"', "!", "x", "&", "H", "J", "K", "L"]) {
    panes = [original, right];
    dispatchWorkspaceAction({ key, target: original, options });
    expect(focused.at(-1)).toBe("left");
    expect(actions.at(-1)).toBe(key);
    const before = actions.length;
    for (const replacement of [
      { ...original, lifetime: Symbol("replacement") },
      { ...original, epoch: 2 },
      { ...original, seat: "changed" },
      right,
    ]) {
      panes = [replacement, right];
      dispatchWorkspaceAction({ key, target: original, options });
      expect(actions).toHaveLength(before);
    }
  }
  panes = [right];
  for (const key of ["d", "?", "c", "n", "p", "1", "s", "r"]) {
    dispatchWorkspaceAction({ key, target: original, options });
    expect(actions.at(-1)).toBe(key);
  }
});
