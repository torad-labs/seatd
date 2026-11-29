import type { Workspace } from "@seatd/protocol/workspace.types";

export type WorkspaceStored = "saved" | "conflict" | "nameTaken" | "limit";
/** Snapshot replacement and deletion compare the revision inside the storage transaction. */
export interface WorkspaceRepository {
  get(id: string): Workspace | undefined;
  list(): readonly Workspace[];
  put(request: { readonly workspace: Workspace; readonly expectedRevision: number | null }): WorkspaceStored;
  remove(request: { readonly id: string; readonly expectedRevision: number }): boolean;
}
