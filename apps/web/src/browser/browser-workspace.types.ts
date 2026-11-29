import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { Workspace } from "@seatd/protocol/workspace.types";

export type BrowserWorkspaceAction =
  | "create"
  | "renameWorkspace"
  | "newWindow"
  | "renameWindow"
  | "closeWindow"
  | "splitRight"
  | "splitBelow"
  | "resizePane"
  | "closePane"
  | "saveLayout"
  | "restoreLayout"
  | "deleteLayout"
  | "deleteWorkspace"
  | "stopProgram";

export interface BrowserWorkspaceTarget {
  readonly workspace: Workspace | undefined;
  readonly windowId: string | undefined;
  readonly paneId: string | undefined;
  readonly seat: string | undefined;
}

export interface BrowserWorkspaceSubmission {
  readonly name: string;
  readonly seat: string;
  readonly ratio: number;
  readonly launch: JsonObject | undefined;
}

export interface BrowserWorkspaceOutcome {
  readonly workspace?: Workspace;
  readonly isDeleted?: boolean;
  readonly stoppedSeat?: string;
}
