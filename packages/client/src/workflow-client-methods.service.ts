import type {
  WorkflowAnnotateRequest,
  WorkflowAnswerRequest,
  WorkflowAwakeableRequest,
  WorkflowBatchRequest,
  WorkflowCallOptions,
  WorkflowCancelRequest,
  WorkflowDecisionsRequest,
  WorkflowJsonObject,
  WorkflowJsonValue,
  WorkflowKeyedRequest,
  WorkflowMenuRequest,
  WorkflowObserveRequest,
  WorkflowProgramClient,
  WorkflowRecoverRequest,
  WorkflowReplayRequest,
  WorkflowResetWorkspaceRequest,
  WorkflowRevokeRequest,
  WorkflowRunRequest,
  WorkflowSelectRequest,
  WorkflowShowRequest,
  WorkflowSubscribeRequest,
} from "./workflow-client.types.ts";

type CallFn = (
  action: string,
  fields?: WorkflowJsonObject,
  options?: WorkflowCallOptions,
) => Promise<WorkflowJsonValue>;

function buildRunMethods(
  call: CallFn,
): Pick<WorkflowProgramClient, "run" | "batch" | "observe" | "answer" | "recover"> {
  return {
    run: (request: WorkflowRunRequest, options?: WorkflowCallOptions): Promise<WorkflowJsonValue> => {
      if (request.argv !== undefined) {
        return call("run", { id: request.id, argv: [...request.argv], cwd: request.cwd }, options);
      }
      return call(
        "run",
        {
          id: request.id,
          plan: request.plan,
          ...(request.objective !== undefined && { objective: request.objective }),
          ...(request.subject !== undefined && { subject: request.subject }),
        },
        options,
      );
    },
    batch: (request: WorkflowBatchRequest, options?: WorkflowCallOptions): Promise<WorkflowJsonValue> =>
      call(
        "batch",
        { id: request.id, plan: request.plan, objective: request.objective, batch: request.batch },
        options,
      ),
    observe: (request: WorkflowObserveRequest, options?: WorkflowCallOptions): Promise<WorkflowJsonValue> =>
      call(
        "observe",
        {
          id: request.id,
          observation: request.observation,
          ...(request.slotId !== undefined && { slotId: request.slotId }),
        },
        options,
      ),
    answer: (request: WorkflowAnswerRequest, options?: WorkflowCallOptions): Promise<WorkflowJsonValue> =>
      call(
        "answer",
        {
          id: request.id,
          receipt: request.receipt,
          ...(request.requestDigest !== undefined && { requestDigest: request.requestDigest }),
          ...(request.operation !== undefined && { operation: request.operation }),
        },
        options,
      ),
    recover: (request: WorkflowRecoverRequest, options?: WorkflowCallOptions): Promise<WorkflowJsonValue> =>
      call(
        "recover",
        {
          id: request.id,
          ...(request.receipt !== undefined && { receipt: request.receipt }),
          ...(request.requestDigest !== undefined && { requestDigest: request.requestDigest }),
          ...(request.operation !== undefined && { operation: request.operation }),
        },
        options,
      ),
  };
}

function buildQueryMethods(call: CallFn): Pick<WorkflowProgramClient, "show" | "list" | "cancel" | "replay"> {
  return {
    show: (request: WorkflowShowRequest, options?: WorkflowCallOptions): Promise<WorkflowJsonValue> =>
      call(
        "show",
        { id: request.id, ...(request.slotId !== undefined && { slotId: request.slotId }) },
        options,
      ),
    list: (options?: WorkflowCallOptions): Promise<WorkflowJsonValue> => call("list", {}, options),
    cancel: (request: WorkflowCancelRequest, options?: WorkflowCallOptions): Promise<WorkflowJsonValue> =>
      call("cancel", { id: request.id }, options),
    replay: (request: WorkflowReplayRequest, options?: WorkflowCallOptions): Promise<WorkflowJsonValue> =>
      call(
        "replay",
        { id: request.id, ...(request.slotId !== undefined && { slotId: request.slotId }) },
        options,
      ),
  };
}

function buildGovernanceMethods(
  call: CallFn,
): Pick<
  WorkflowProgramClient,
  | "menu"
  | "select"
  | "decisions"
  | "subscribe"
  | "annotate"
  | "revoke"
  | "awakeable"
  | "keyed"
  | "resetWorkspace"
> {
  return {
    menu: (request: WorkflowMenuRequest, options?: WorkflowCallOptions): Promise<WorkflowJsonValue> =>
      call("menu", { id: request.id }, options),
    select: (request: WorkflowSelectRequest, options?: WorkflowCallOptions): Promise<WorkflowJsonValue> =>
      call(
        "select",
        {
          id: request.id,
          selection: request.selection,
          ...(request.servedCheckpoint !== undefined && { servedCheckpoint: request.servedCheckpoint }),
        },
        options,
      ),
    decisions: (
      request: WorkflowDecisionsRequest,
      options?: WorkflowCallOptions,
    ): Promise<WorkflowJsonValue> => call("decisions", { id: request.id }, options),
    subscribe: (
      request: WorkflowSubscribeRequest,
      options?: WorkflowCallOptions,
    ): Promise<WorkflowJsonValue> => call("subscribe", { id: request.id, profile: request.profile }, options),
    annotate: (request: WorkflowAnnotateRequest, options?: WorkflowCallOptions): Promise<WorkflowJsonValue> =>
      call("annotate", { id: request.id, record: request.record }, options),
    revoke: (request: WorkflowRevokeRequest, options?: WorkflowCallOptions): Promise<WorkflowJsonValue> =>
      call("revoke", { id: request.id, subscriber: request.subscriber, revision: request.revision }, options),
    awakeable: (
      request: WorkflowAwakeableRequest,
      options?: WorkflowCallOptions,
    ): Promise<WorkflowJsonValue> =>
      call(
        "awakeable",
        {
          id: request.id,
          awakeableId: request.awakeableId,
          payload: request.payload,
          ...(request.callbackToken !== undefined && { callbackToken: request.callbackToken }),
        },
        options,
      ),
    keyed: (request: WorkflowKeyedRequest, options?: WorkflowCallOptions): Promise<WorkflowJsonValue> =>
      call(
        "keyed",
        {
          id: request.id,
          scope: request.scope,
          key: request.key,
          event: request.event,
          payload: request.payload,
        },
        options,
      ),
    resetWorkspace: (
      request: WorkflowResetWorkspaceRequest,
      options?: WorkflowCallOptions,
    ): Promise<WorkflowJsonValue> => call("resetWorkspace", { workspace: request.workspace }, options),
  };
}

type Management=Pick<WorkflowProgramClient,
 "inspect"|"inventory"|"archive"|"withdraw"|"abandon"|"cursors"|"project"|"attach"|"links"|
 "prepare"|"ready"|"barrier"|"activate"|"trigger"|"cancelChild">;

function buildManagementMethods(call:CallFn):Management {
 return {
   inspect:({id},options)=>call("inspect",{id},options),
   inventory:(options)=>call("inventory",{},options),
   archive:({id},options)=>call("archive",{id},options),
   withdraw:({id,slotId},options)=>call("withdraw",{id,slotId},options),
   abandon:({id,slotId,originalRun},options)=>call("abandon",{id,slotId,originalRun},options),
   cursors:({id,slotId},options)=>call("cursors",{id,slotId},options),
   project:({id,slotId,projection},options)=>call("project",{id,slotId,projection},options),
   links:({id},options)=>call("links",{id},options),
   attach:({id,port,trigger,revision,child},options)=>call("attach",{id,port,trigger,revision,child},options),
   prepare:(request,options)=>call("prepare",{...request},options),
   ready:(request,options)=>call("ready",{...request},options),
   barrier:(request,options)=>call("barrier",{...request},options),
   activate:(request,options)=>call("activate",{...request},options),
   trigger:(request,options)=>call("trigger",{...request},options),
   cancelChild:({id,port,trigger,epoch},options)=>call("cancel",{id,port,trigger,epoch},options),
 };
}
export type { CallFn };
export { buildManagementMethods, buildGovernanceMethods, buildQueryMethods, buildRunMethods };
