import type { ViewportInput } from "@seatd/protocol/viewport-input";
import type { WorkspacePaneRect } from "@seatd/protocol/workspace-geometry";

interface WorkspaceInputTarget {
  readonly paneId: string;
  readonly seat: string;
  readonly lifetime: symbol;
  readonly epoch: number;
  readonly rect: WorkspacePaneRect;
  readonly viewport: ViewportInput | undefined;
  readonly isReady: boolean;
  readonly isBracketedPaste: boolean;
}
interface WorkspaceInputSnapshot {
  readonly focused: WorkspaceInputTarget | undefined;
  readonly panes: readonly WorkspaceInputTarget[];
}
interface WorkspaceInputOptions {
  readonly prefix: string;
  snapshot(): WorkspaceInputSnapshot;
  send(target: WorkspaceInputTarget | undefined, bytes: Uint8Array): void;
  action(key: string, target: WorkspaceInputTarget | undefined): "capture" | "continue";
  focus(paneId: string): void;
}

export type { WorkspaceInputOptions, WorkspaceInputSnapshot, WorkspaceInputTarget };
