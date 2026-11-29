import { describeFailure } from "@seatd/client/client-failure";
import type { SeatdClient } from "@seatd/client/seatd-client";
import { resolveWorkDir } from "@seatd/client/working-directory";
import type {
  WorkspaceDeleteResult,
  WorkspaceListResult,
  WorkspaceResult,
} from "@seatd/protocol/verb-workspace";
import { WORKSPACE_LIMITS, type Workspace, type WorkspaceEdit } from "@seatd/protocol/workspace.types";
import type { CliEnvironment } from "../cli/cli-environment.types.ts";
import type { WorkspaceCommand } from "./workspace-command.policy.ts";

type WorkspaceOperationResult = WorkspaceDeleteResult | WorkspaceListResult | WorkspaceResult;
async function findWorkspace(client: SeatdClient, name: string): Promise<Workspace> {
  const listed = await client.workspaceList();
  if (!listed.ok) {
    throw new Error(describeFailure(listed.error));
  }
  const summary =
    listed.value.workspaces.find((candidate) => candidate.id === name) ??
    listed.value.workspaces.find((candidate) => candidate.name === name);
  if (summary === undefined) {
    throw new Error(`unknown workspace ${name}`);
  }
  const found = await client.workspaceGet(summary.id);
  if (!found.ok) {
    throw new Error(describeFailure(found.error));
  }
  return found.value.workspace;
}
async function editWorkspace(input: {
  readonly client: SeatdClient;
  readonly workspace: Workspace;
  readonly edit: WorkspaceEdit;
}): Promise<Workspace> {
  const result = await input.client.workspaceEdit({
    workspaceId: input.workspace.id,
    expectedRevision: input.workspace.revision,
    edit: input.edit,
  });
  if (!result.ok) {
    throw new Error(describeFailure(result.error));
  }
  return result.value.workspace;
}
async function launchWorkspaceSeat(input: {
  readonly client: SeatdClient;
  readonly seat: string;
  readonly argv: readonly string[];
  readonly workDir: string;
  readonly environment: CliEnvironment;
}): Promise<void> {
  const [provider] = input.argv;
  if (provider === undefined || provider.length === 0) {
    throw new Error("launch needs a command");
  }
  const env = Object.fromEntries(
    Object.entries(input.environment.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
  const result = await input.client.start({
    seat: input.seat,
    provider,
    argv: input.argv,
    workDir: input.workDir,
    env,
  });
  if (!result.ok) {
    throw new Error(describeFailure(result.error));
  }
}
function changeOf(command: WorkspaceCommand, workspace: Workspace): WorkspaceEdit {
  const [, second = "", third = ""] = command.operands;
  let axis: "horizontal" | "vertical" = "horizontal";
  if (command.flags.get("--axis") === "vertical") {
    axis = "vertical";
  }
  const windowId =
    workspace.windows.find((candidate) => candidate.id === second)?.id ??
    workspace.windows.find((candidate) => candidate.name === second)?.id ??
    second;
  switch (command.action) {
    case "rename":
      return { kind: "renameWorkspace", name: second };
    case "window-new":
    case "window-launch":
      return { kind: "newWindow", name: second, seat: third };
    case "window-rename":
      return { kind: "renameWindow", windowId, name: third };
    case "window-close":
      return { kind: "closeWindow", windowId };
    case "pane-split":
    case "pane-launch":
      return {
        kind: "splitPane",
        paneId: second,
        seat: third,
        axis,
        ratio: Number(command.flags.get("--ratio") ?? WORKSPACE_LIMITS.defaultRatio),
      };
    case "pane-resize":
      return { kind: "resizePane", splitId: second, ratio: Number(third) };
    case "pane-close":
      return { kind: "closePane", paneId: second };
    case "layout-save":
      return { kind: "saveLayout", name: second };
    case "layout-restore":
      return { kind: "restoreLayout", name: second };
    case "layout-delete":
      return { kind: "deleteLayout", name: second };
    default:
      throw new Error(`unsupported structural action ${command.action}`);
  }
}
async function runWorkspaceOperation(input: {
  readonly command: WorkspaceCommand;
  readonly client: SeatdClient;
  readonly environment: CliEnvironment;
}): Promise<WorkspaceOperationResult> {
  const { command, client } = input;
  const [first = "", second = ""] = command.operands;
  if (command.action === "list") {
    const listed = await client.workspaceList();
    if (!listed.ok) {
      throw new Error(describeFailure(listed.error));
    }
    return listed.value;
  }
  if (command.action === "create") {
    const created = await client.workspaceCreate({
      name: first,
      seat: second,
      windowName: command.flags.get("--window") ?? "main",
    });
    if (!created.ok) {
      throw new Error(describeFailure(created.error));
    }
    return created.value;
  }
  const workspace = await findWorkspace(client, first);
  if (command.action === "show") {
    return { workspace };
  }
  if (command.action === "delete") {
    const deleted = await client.workspaceDelete({
      workspaceId: workspace.id,
      expectedRevision: workspace.revision,
    });
    if (!deleted.ok) {
      throw new Error(describeFailure(deleted.error));
    }
    return deleted.value;
  }
  return applyChange({ ...input, workspace });
}
async function applyChange(input: {
  readonly command: WorkspaceCommand;
  readonly client: SeatdClient;
  readonly environment: CliEnvironment;
  readonly workspace: Workspace;
}): Promise<WorkspaceResult> {
  const { command, client, workspace } = input;
  const [, , seat = ""] = command.operands;
  const change = changeOf(command, workspace);
  const isLaunch = command.action === "pane-launch" || command.action === "window-launch";
  if (isLaunch) {
    await launchWorkspaceSeat({
      client,
      seat,
      argv: command.argv,
      workDir: resolveWorkDir({
        path: command.flags.get("--cwd") ?? input.environment.cwd,
        cwd: input.environment.cwd,
      }),
      environment: input.environment,
    });
  }
  try {
    return { workspace: await editWorkspace({ client, workspace, edit: change }) };
  } catch (error) {
    let detail = String(error);
    if (error instanceof Error) {
      detail = error.message;
    }
    if (isLaunch) {
      detail += `; seat ${seat} was launched and remains reachable with seatd attach ${seat}`;
    }
    throw new Error(detail, { cause: error });
  }
}

export { editWorkspace, findWorkspace, launchWorkspaceSeat, runWorkspaceOperation };
