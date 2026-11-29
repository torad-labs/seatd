import type { Result } from "@seatd/protocol/protocol-result";
import type {
  WorkspaceCreateArguments,
  WorkspaceDeleteArguments,
  WorkspaceDeleteResult,
  WorkspaceEditArguments,
  WorkspaceListResult,
  WorkspaceResult,
} from "@seatd/protocol/verb-workspace";
import type { ClientFailure } from "./client-failure.ts";
import type { SeatdClient } from "./seatd-client.types.ts";
import type { SeatdConnection } from "./seatd-connection.service.ts";

export type WorkspaceClientVerbs = Pick<
  SeatdClient,
  "workspaceList" | "workspaceGet" | "workspaceCreate" | "workspaceEdit" | "workspaceDelete"
>;

/** All writes require the revision that the viewer actually observed; conflicts never retry silently. */
export function workspaceVerbsOf(connection: SeatdConnection): WorkspaceClientVerbs {
  return {
    workspaceList: (): Promise<Result<WorkspaceListResult, ClientFailure>> =>
      connection.sendVerb("workspaceList"),
    workspaceGet: (workspaceId: string): Promise<Result<WorkspaceResult, ClientFailure>> =>
      connection.sendVerb("workspaceGet", { workspaceId }),
    workspaceCreate: (args: WorkspaceCreateArguments): Promise<Result<WorkspaceResult, ClientFailure>> =>
      connection.sendVerb("workspaceCreate", args),
    workspaceEdit: (args: WorkspaceEditArguments): Promise<Result<WorkspaceResult, ClientFailure>> =>
      connection.sendVerb("workspaceEdit", args),
    workspaceDelete: (
      args: WorkspaceDeleteArguments,
    ): Promise<Result<WorkspaceDeleteResult, ClientFailure>> => connection.sendVerb("workspaceDelete", args),
  };
}
