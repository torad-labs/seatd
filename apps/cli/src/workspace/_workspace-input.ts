import { WorkspaceInput, type WorkspaceInputTarget } from "./workspace-input.policy.ts";
import type { WorkspaceInputSnapshot } from "./workspace-input.types.ts";

const RIGHT_COL = 21;
const CSI = "\u001b[";
function target(paneId: string, x = 0): WorkspaceInputTarget {
  return {
    paneId,
    seat: paneId,
    lifetime: Symbol("pane view"),
    epoch: 1,
    isReady: true,
    isBracketedPaste: true,
    viewport: { col: 7, row: 9, mouseEncoding: "sgr" },
    rect: { paneId, seat: paneId, x, y: 0, cols: 20, rows: 10 },
  };
}
function fixture(prefix = "\u0001"): {
  readonly input: WorkspaceInput;
  readonly writes: Array<{ readonly pane: string | undefined; readonly text: string }>;
  readonly received: Map<string | undefined, number[]>;
  readonly actions: string[];
  /** The pane each action was given, in the actions' order. */
  readonly owners: Array<string | undefined>;
  focus(pane: WorkspaceInputTarget): void;
} {
  const left = target("left");
  const right = target("right", RIGHT_COL);
  let focused = left;
  const writes: Array<{ readonly pane: string | undefined; readonly text: string }> = [];
  const received = new Map<string | undefined, number[]>();
  const actions: string[] = [];
  const owners: Array<string | undefined> = [];
  const input = new WorkspaceInput({
    prefix,
    snapshot: (): WorkspaceInputSnapshot => ({ focused, panes: [left, right] }),
    send: (pane: WorkspaceInputTarget | undefined, bytes: Uint8Array): void => {
      writes.push({ pane: pane?.paneId, text: new TextDecoder().decode(bytes) });
      received.set(pane?.paneId, [...(received.get(pane?.paneId) ?? []), ...bytes]);
    },
    action: (key: string, owner: WorkspaceInputTarget | undefined): "continue" => {
      actions.push(key);
      owners.push(owner?.paneId);
      if (key === "o") {
        focused = right;
      }
      return "continue";
    },
    focus: (id: string): void => {
      focused = [left, right].find((pane) => pane.paneId === id) ?? focused;
    },
  });
  return {
    input,
    writes,
    received,
    actions,
    owners,
    focus: (pane: WorkspaceInputTarget): void => {
      focused = pane;
    },
  };
}

export { CSI, fixture, RIGHT_COL, target };
