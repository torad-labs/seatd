import { readStartResult } from "@seatd/protocol/verb-results-lifecycle";
import { readWorkspaceResult } from "@seatd/protocol/verb-workspace";
import { WORKSPACE_LIMITS, type WorkspaceEdit } from "@seatd/protocol/workspace.types";
import { failureText } from "./browser-labels.policy.ts";
import type { BrowserWire } from "./browser-wire.adapter.ts";
import { workspaceParentSplit, workspaceWindow } from "./browser-workspace.policy.ts";
import type {
  BrowserWorkspaceAction,
  BrowserWorkspaceOutcome,
  BrowserWorkspaceSubmission,
  BrowserWorkspaceTarget,
} from "./browser-workspace.types.ts";

function editOf(
  action: BrowserWorkspaceAction,
  target: BrowserWorkspaceTarget,
  submission: BrowserWorkspaceSubmission,
): WorkspaceEdit {
  switch (action) {
    case "renameWorkspace":
      return { kind: action, name: submission.name };
    case "newWindow":
      return { kind: action, name: submission.name, seat: submission.seat };
    case "renameWindow":
      return { kind: action, windowId: target.windowId ?? "", name: submission.name };
    case "closeWindow":
      return { kind: action, windowId: target.windowId ?? "" };
    case "splitRight":
      return {
        kind: "splitPane",
        paneId: target.paneId ?? "",
        seat: submission.seat,
        axis: "horizontal",
        ratio: WORKSPACE_LIMITS.defaultRatio,
      };
    case "splitBelow":
      return {
        kind: "splitPane",
        paneId: target.paneId ?? "",
        seat: submission.seat,
        axis: "vertical",
        ratio: WORKSPACE_LIMITS.defaultRatio,
      };
    case "closePane":
      return { kind: action, paneId: target.paneId ?? "" };
    case "saveLayout":
    case "restoreLayout":
    case "deleteLayout":
      return { kind: action, name: submission.name };
    case "resizePane": {
      if (target.workspace === undefined) {
        throw new Error("Choose a workspace first.");
      }
      const window = workspaceWindow(target.workspace, target.windowId);
      if (window === undefined) {
        throw new Error("Choose a window first.");
      }
      const split = workspaceParentSplit(window.root, target.paneId ?? "");
      if (split === undefined) {
        throw new Error("This window has one pane. Split it before resizing.");
      }
      return { kind: action, splitId: split.id, ratio: submission.ratio };
    }
    case "create":
    case "deleteWorkspace":
    case "stopProgram":
      throw new Error("This action does not edit a workspace tree.");
    default: {
      const unexpected: never = action;
      throw new Error(`Unknown workspace action: ${unexpected}`);
    }
  }
}

async function mutateWorkspace(
  catalog: BrowserWire,
  action: BrowserWorkspaceAction,
  options: { readonly target: BrowserWorkspaceTarget; readonly submission: BrowserWorkspaceSubmission },
): Promise<BrowserWorkspaceOutcome> {
  const { target, submission } = options;
  if (action === "stopProgram") {
    if (target.seat === undefined) {
      throw new Error("Choose a pane before stopping a program.");
    }
    await catalog.call("stop", { seat: target.seat });
    return { stoppedSeat: target.seat };
  }
  if (action === "create") {
    const result = readWorkspaceResult(
      await catalog.call("workspaceCreate", {
        name: submission.name,
        windowName: "main",
        seat: submission.seat,
      }),
    );
    if (!result.ok) {
      throw new Error("Cannot read the created workspace.");
    }
    return result.value;
  }
  if (target.workspace === undefined) {
    throw new Error("Choose a workspace first.");
  }
  const revision = { workspaceId: target.workspace.id, expectedRevision: target.workspace.revision };
  if (action === "deleteWorkspace") {
    await catalog.call("workspaceDelete", revision);
    return { isDeleted: true };
  }
  const edit = editOf(action, target, submission);
  const result = readWorkspaceResult(await catalog.call("workspaceEdit", { ...revision, edit }));
  if (!result.ok) {
    throw new Error("Cannot read the updated workspace.");
  }
  return result.value;
}

export async function performWorkspaceAction(
  catalog: BrowserWire,
  action: BrowserWorkspaceAction,
  options: { readonly target: BrowserWorkspaceTarget; readonly submission: BrowserWorkspaceSubmission },
): Promise<BrowserWorkspaceOutcome> {
  let createdSeat: string | undefined;
  try {
    if (options.submission.launch !== undefined) {
      const started = readStartResult(await catalog.call("start", options.submission.launch));
      if (!started.ok) {
        throw new Error("Cannot read the started program. Refresh Seats before trying again.");
      }
      createdSeat = started.value.seat;
    }
    return await mutateWorkspace(catalog, action, options);
  } catch (error) {
    if (createdSeat !== undefined) {
      throw new Error(
        `Program ${createdSeat} was started and remains available in Seats. The layout was not changed: ${failureText(error)} Select the program in Seats before trying another layout action.`,
        { cause: error },
      );
    }
    if (options.submission.launch !== undefined) {
      throw new Error(
        `Launch for ${options.submission.seat} was not confirmed. Check Seats before retrying; the program may already be running. ${failureText(error)}`,
        { cause: error },
      );
    }
    throw error;
  }
}
