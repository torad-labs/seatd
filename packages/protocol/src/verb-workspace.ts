import type { JsonObject, JsonValue } from "./json-value.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";
import type { VerbShape as ProtocolVerbShape } from "./verb-set.types.ts";
import type { VerbSpec } from "./verb-spec.ts";
import { type NoArguments, parseNothing } from "./verbs-seat-or-nothing.ts";
import {
  WORKSPACE_LIMITS,
  type Workspace,
  type WorkspaceEdit,
  type WorkspaceSummary,
} from "./workspace.types.ts";
import {
  isWorkspaceRatio,
  isWorkspaceRevision,
  isWorkspaceText,
  readWorkspace,
  workspaceObject,
} from "./workspace-reader.ts";

const WORKSPACE_CAPABILITY = "workspaces";
const CAPABILITY_PLACE = 19;
interface WorkspaceCreateArguments extends JsonObject {
  readonly name: string;
  readonly seat: string;
  readonly windowName: string;
}
interface WorkspaceGetArguments extends JsonObject {
  readonly workspaceId: string;
}
type WorkspaceDeleteArguments = WorkspaceGetArguments & {
  readonly expectedRevision: number;
};
type WorkspaceEditArguments = WorkspaceDeleteArguments & {
  readonly edit: WorkspaceEdit;
};
interface WorkspaceListResult extends JsonObject {
  readonly workspaces: readonly WorkspaceSummary[];
}
interface WorkspaceResult extends JsonObject {
  readonly workspace: Workspace;
}
interface WorkspaceDeleteResult extends JsonObject {
  readonly isDeleted: boolean;
}
declare module "./verb-set.types.ts" {
  interface VerbShapes {
    readonly workspaceList: ProtocolVerbShape<NoArguments, WorkspaceListResult>;
    readonly workspaceGet: ProtocolVerbShape<WorkspaceGetArguments, WorkspaceResult>;
    readonly workspaceCreate: ProtocolVerbShape<WorkspaceCreateArguments, WorkspaceResult>;
    readonly workspaceEdit: ProtocolVerbShape<WorkspaceEditArguments, WorkspaceResult>;
    readonly workspaceDelete: ProtocolVerbShape<WorkspaceDeleteArguments, WorkspaceDeleteResult>;
  }
}
function parseWorkspaceGet(args: JsonObject | undefined): ParseResult<WorkspaceGetArguments> {
  if (isWorkspaceText(args?.workspaceId)) {
    return ok({ workspaceId: args.workspaceId });
  }
  return malformed("workspaceId must be a bounded nonempty string");
}
function parseWorkspaceDelete(args: JsonObject | undefined): ParseResult<WorkspaceDeleteArguments> {
  const target = parseWorkspaceGet(args);
  if (!target.ok) {
    return target;
  }
  if (isWorkspaceRevision(args?.expectedRevision)) {
    return ok({ ...target.value, expectedRevision: args.expectedRevision });
  }
  return malformed("expectedRevision must be a positive safe integer");
}
function parseWorkspaceCreate(args: JsonObject | undefined): ParseResult<WorkspaceCreateArguments> {
  const windowName = args?.windowName ?? "main";
  if (!(isWorkspaceText(args?.name) && isWorkspaceText(args?.seat) && isWorkspaceText(windowName))) {
    return malformed("workspace creation requires bounded name, seat and windowName strings");
  }
  return ok({ name: args.name, seat: args.seat, windowName });
}

function readTreeEdit(edit: JsonObject): WorkspaceEdit | undefined {
  if (edit.kind === "closePane" && isWorkspaceText(edit.paneId)) {
    return { kind: edit.kind, paneId: edit.paneId };
  }
  if (edit.kind === "resizePane" && isWorkspaceText(edit.splitId) && isWorkspaceRatio(edit.ratio)) {
    return { kind: edit.kind, splitId: edit.splitId, ratio: edit.ratio };
  }
  if (
    edit.kind === "splitPane" &&
    isWorkspaceText(edit.paneId) &&
    isWorkspaceText(edit.seat) &&
    (edit.axis === "horizontal" || edit.axis === "vertical") &&
    isWorkspaceRatio(edit.ratio)
  ) {
    return { kind: edit.kind, paneId: edit.paneId, seat: edit.seat, axis: edit.axis, ratio: edit.ratio };
  }
  return undefined;
}
function readWindowEdit(edit: JsonObject): WorkspaceEdit | undefined {
  if (edit.kind === "newWindow" && isWorkspaceText(edit.name) && isWorkspaceText(edit.seat)) {
    return { kind: edit.kind, name: edit.name, seat: edit.seat };
  }
  if (edit.kind === "renameWindow" && isWorkspaceText(edit.windowId) && isWorkspaceText(edit.name)) {
    return { kind: edit.kind, windowId: edit.windowId, name: edit.name };
  }
  if (edit.kind === "closeWindow" && isWorkspaceText(edit.windowId)) {
    return { kind: edit.kind, windowId: edit.windowId };
  }
  return undefined;
}
function readEdit(value: JsonValue | undefined): WorkspaceEdit | undefined {
  const edit = workspaceObject(value);
  if (edit === undefined) {
    return undefined;
  }
  if (
    (edit.kind === "renameWorkspace" ||
      edit.kind === "saveLayout" ||
      edit.kind === "restoreLayout" ||
      edit.kind === "deleteLayout") &&
    isWorkspaceText(edit.name)
  ) {
    return { kind: edit.kind, name: edit.name };
  }
  return readWindowEdit(edit) ?? readTreeEdit(edit);
}
function parseWorkspaceEdit(args: JsonObject | undefined): ParseResult<WorkspaceEditArguments> {
  const target = parseWorkspaceDelete(args);
  if (!target.ok) {
    return target;
  }
  const edit = readEdit(args?.edit);
  if (edit === undefined) {
    return malformed("invalid workspace edit");
  }
  return ok({ ...target.value, edit });
}
function readWorkspaceResult(result: JsonValue): ParseResult<WorkspaceResult> {
  const value = workspaceObject(result)?.workspace;
  if (value === undefined) {
    return malformed("reply has no workspace");
  }
  const workspace = readWorkspace(value);
  if (workspace.ok) {
    return ok({ workspace: workspace.value });
  }
  return workspace;
}
function readWorkspaceListResult(result: JsonValue): ParseResult<WorkspaceListResult> {
  const rows = workspaceObject(result)?.workspaces;
  if (!Array.isArray(rows) || rows.length > WORKSPACE_LIMITS.workspaces) {
    return malformed("reply has invalid workspaces");
  }
  const workspaces: WorkspaceSummary[] = [];
  for (const value of rows) {
    const row = workspaceObject(value);
    if (
      row === undefined ||
      !isWorkspaceText(row.id) ||
      !isWorkspaceText(row.name) ||
      !isWorkspaceRevision(row.revision) ||
      typeof row.windowCount !== "number" ||
      !Number.isInteger(row.windowCount) ||
      row.windowCount < 1 ||
      row.windowCount > WORKSPACE_LIMITS.windows ||
      workspaces.some((existing) => existing.id === row.id)
    ) {
      return malformed("reply has invalid workspace summary");
    }
    workspaces.push({ id: row.id, name: row.name, revision: row.revision, windowCount: row.windowCount });
  }
  return ok({ workspaces });
}
function readWorkspaceDeleteResult(result: JsonValue): ParseResult<WorkspaceDeleteResult> {
  const isDeleted = workspaceObject(result)?.isDeleted;
  if (typeof isDeleted === "boolean") {
    return ok({ isDeleted });
  }
  return malformed("reply has no isDeleted boolean");
}
const common = {
  targetArgument: undefined,
  capability: WORKSPACE_CAPABILITY,
} as const;
const WORKSPACE_LIST_VERB: VerbSpec<NoArguments, WorkspaceListResult> = {
  ...common,
  access: {
    callers: "everyone",
    attach: "never",
    web: "watch",
    mode: "observe",
    targetRelations: ["granted", "host"],
  },
  waits: false,
  addedCapabilities: [{ capability: WORKSPACE_CAPABILITY, place: CAPABILITY_PLACE, optIn: undefined }],
  parseArguments: parseNothing,
  readResult: readWorkspaceListResult,
};
const WORKSPACE_GET_VERB: VerbSpec<WorkspaceGetArguments, WorkspaceResult> = {
  ...common,
  access: {
    callers: "everyone",
    attach: "never",
    web: "watch",
    mode: "observe",
    targetRelations: ["granted", "host"],
  },
  waits: false,
  parseArguments: parseWorkspaceGet,
  readResult: readWorkspaceResult,
};
const WORKSPACE_CREATE_VERB: VerbSpec<WorkspaceCreateArguments, WorkspaceResult> = {
  ...common,
  access: {
    callers: "everyone",
    attach: "never",
    web: "control",
    mode: "partitioned",
    targetRelations: ["granted", "host"],
  },
  waits: false,
  parseArguments: parseWorkspaceCreate,
  readResult: readWorkspaceResult,
};
const WORKSPACE_EDIT_VERB: VerbSpec<WorkspaceEditArguments, WorkspaceResult> = {
  ...common,
  access: {
    callers: "everyone",
    attach: "never",
    web: "control",
    mode: "partitioned",
    targetRelations: ["granted", "host"],
  },
  waits: false,
  parseArguments: parseWorkspaceEdit,
  readResult: readWorkspaceResult,
};
const WORKSPACE_DELETE_VERB: VerbSpec<WorkspaceDeleteArguments, WorkspaceDeleteResult> = {
  ...common,
  access: {
    callers: "everyone",
    attach: "never",
    web: "control",
    mode: "partitioned",
    targetRelations: ["granted", "host"],
  },
  waits: false,
  parseArguments: parseWorkspaceDelete,
  readResult: readWorkspaceDeleteResult,
};

export type {
  WorkspaceCreateArguments,
  WorkspaceDeleteArguments,
  WorkspaceDeleteResult,
  WorkspaceEditArguments,
  WorkspaceGetArguments,
  WorkspaceListResult,
  WorkspaceResult,
};
export {
  parseWorkspaceCreate,
  parseWorkspaceDelete,
  parseWorkspaceEdit,
  parseWorkspaceGet,
  readWorkspaceDeleteResult,
  readWorkspaceListResult,
  readWorkspaceResult,
  WORKSPACE_CAPABILITY,
  WORKSPACE_CREATE_VERB,
  WORKSPACE_DELETE_VERB,
  WORKSPACE_EDIT_VERB,
  WORKSPACE_GET_VERB,
  WORKSPACE_LIST_VERB,
};
