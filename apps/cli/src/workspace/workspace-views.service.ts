import type { SeatdClient } from "@seatd/client/seatd-client";
import type { Workspace } from "@seatd/protocol/workspace.types";
import type { WorkspaceGeometry } from "@seatd/protocol/workspace-geometry";
import type { TerminalDimensions } from "../adapters/tty/tty.adapter.ts";
import { WorkspaceActivity } from "./workspace-activity.service.ts";
import { WorkspacePaneView } from "./workspace-pane.service.ts";
import { geometryOf, type WorkspaceSelection } from "./workspace-view.policy.ts";

const MIN_TERMINAL_ROWS = 4;
interface WorkspaceViewsOptions {
  readonly isReadOnly: boolean;
  open(): Promise<SeatdClient>;
  client(): SeatdClient;
  changed(): Promise<void>;
  failed(error: unknown): void;
}
/** Observer lifetimes belong to visible leaves, never to shared seat processes. */
class WorkspaceViews implements Disposable {
  readonly items = new Map<string, WorkspacePaneView>();
  geometry: WorkspaceGeometry = { isCompact: true, panes: [], dividers: [] };
  generation = 0;
  readonly activity: WorkspaceActivity;
  private readonly options: WorkspaceViewsOptions;
  constructor(options: WorkspaceViewsOptions) {
    this.options = options;
    this.activity = new WorkspaceActivity({
      ...options,
      panes: (): Iterable<WorkspacePaneView> => this.items.values(),
    });
  }
  reconcile(input: {
    readonly workspace: Workspace;
    readonly selection: WorkspaceSelection;
    readonly size: TerminalDimensions;
  }): void {
    this.generation += 1;
    this.geometry = geometryOf({ ...input, cols: input.size.cols, rows: input.size.rows - 2 });
    if (input.size.rows < MIN_TERMINAL_ROWS) {
      this.geometry = { isCompact: true, panes: [], dividers: [] };
    }
    for (const [id, view] of this.items) {
      const rect = this.geometry.panes.find(
        (candidate) => candidate.paneId === id && candidate.seat === view.rect.seat,
      );
      if (rect === undefined) {
        view[Symbol.dispose]();
        this.items.delete(id);
      }
    }
    for (const outer of this.geometry.panes) {
      const rect = { ...outer, y: outer.y + 1, rows: outer.rows - 1 };
      const existing = this.items.get(rect.paneId);
      if (existing === undefined) {
        const view = new WorkspacePaneView({ rect, ...this.options });
        this.items.set(rect.paneId, view);
        view.start();
      } else {
        existing.resize(rect);
      }
    }
    this.activity.adopt();
  }
  [Symbol.dispose](): void {
    this.activity[Symbol.dispose]();
    for (const view of this.items.values()) {
      view[Symbol.dispose]();
    }
    this.items.clear();
  }
}

export { WorkspaceViews };
