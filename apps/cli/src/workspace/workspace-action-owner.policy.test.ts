import { expect, test } from "bun:test";
import { target } from "./_workspace-input.ts";
import { dispatchWorkspaceAction } from "./workspace-action-owner.policy.ts";
import { WorkspaceInput, type WorkspaceInputTarget } from "./workspace-input.policy.ts";
import type { WorkspaceInputOptions } from "./workspace-input.types.ts";

test("fragmented default and Escape prefixes pass the initiating lifetime to action dispatch", () => {
  for (const prefix of ["\u0001", "\u001b"]) {
    const original = target("left");
    let focused = original;
    const owners: Array<WorkspaceInputTarget | undefined> = [];
    const input = new WorkspaceInput({
      prefix,
      snapshot: () => ({ focused, panes: [original, focused] }),
      send: () => undefined,
      focus: () => undefined,
      action: (_: string, owner: WorkspaceInputTarget | undefined) => {
        owners.push(owner);
        return "continue";
      },
    });
    input.accept(new TextEncoder().encode(prefix));
    focused = target("right");
    input.accept(new TextEncoder().encode("H"));
    expect(owners).toEqual([original]);
  }
});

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
