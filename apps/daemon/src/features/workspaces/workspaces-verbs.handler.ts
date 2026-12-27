import type { VerbReply } from "@seatd/protocol/verb-reply.types";
import type {
  WorkspaceCreateArguments,
  WorkspaceDeleteArguments,
  WorkspaceEditArguments,
  WorkspaceGetArguments,
} from "@seatd/protocol/verb-workspace";
import type { NoArguments } from "@seatd/protocol/verbs-seat-or-nothing";
import { handlerOf, type VerbContext, type VerbHandler } from "#kernel/verb-handler.ts";
import type { WorkspacesService } from "./workspaces.service.ts";

interface WorkspacesVerbPorts {
  readonly workspaces: WorkspacesService;
}
type Context = VerbContext<WorkspacesVerbPorts>;
function runList(context: Context): Promise<VerbReply> {
  return Promise.resolve({ kind: "reply", result: { workspaces: context.features.workspaces.list() } });
}
function runGet(context: Context, args: WorkspaceGetArguments): Promise<VerbReply> {
  const result = context.features.workspaces.get(args.workspaceId);
  if (result.ok) {
    return Promise.resolve({ kind: "reply", result: { workspace: result.value } });
  }
  return Promise.resolve({ kind: "refused", failure: result.error });
}
function runCreate(context: Context, args: WorkspaceCreateArguments): Promise<VerbReply> {
  const result = context.features.workspaces.create(args);
  if (result.ok) {
    return Promise.resolve({ kind: "reply", result: { workspace: result.value } });
  }
  return Promise.resolve({ kind: "refused", failure: result.error });
}
function runEdit(context: Context, args: WorkspaceEditArguments): Promise<VerbReply> {
  const result = context.features.workspaces.edit(args);
  if (result.ok) {
    return Promise.resolve({ kind: "reply", result: { workspace: result.value } });
  }
  return Promise.resolve({ kind: "refused", failure: result.error });
}
function runDelete(context: Context, args: WorkspaceDeleteArguments): Promise<VerbReply> {
  const result = context.features.workspaces.remove(args);
  if (result.ok) {
    return Promise.resolve({ kind: "reply", result: { isDeleted: result.value } });
  }
  return Promise.resolve({ kind: "refused", failure: result.error });
}
interface WorkspacesVerbs {
  readonly workspaceList: VerbHandler<NoArguments, VerbReply>;
  readonly workspaceGet: VerbHandler<WorkspaceGetArguments, VerbReply>;
  readonly workspaceCreate: VerbHandler<WorkspaceCreateArguments, VerbReply>;
  readonly workspaceEdit: VerbHandler<WorkspaceEditArguments, VerbReply>;
  readonly workspaceDelete: VerbHandler<WorkspaceDeleteArguments, VerbReply>;
}
/** Open to the host, the configured roles and every seat, and closed to an attach token. No process lifecycle effects. */
function workspacesVerbs(features: WorkspacesVerbPorts): WorkspacesVerbs {
  return {
    workspaceList: handlerOf(features, { run: runList }),
    workspaceGet: handlerOf(features, { run: runGet }),
    workspaceCreate: handlerOf(features, { run: runCreate }),
    workspaceEdit: handlerOf(features, { run: runEdit }),
    workspaceDelete: handlerOf(features, { run: runDelete }),
  };
}

export type { WorkspacesVerbPorts, WorkspacesVerbs };
export { workspacesVerbs };
