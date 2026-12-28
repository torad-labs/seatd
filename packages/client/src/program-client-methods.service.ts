import type {
  ProgramAbandonRequest,
  ProgramAnnotateRequest,
  ProgramAnswerRequest,
  ProgramAttachRequest,
  ProgramAwakeableRequest,
  ProgramBatchRequest,
  ProgramCallOptions,
  ProgramCancelRequest,
  ProgramClient,
  ProgramDecisionsRequest,
  ProgramEpochRequest,
  ProgramJsonObject,
  ProgramJsonValue,
  ProgramKeyedRequest,
  ProgramMenuRequest,
  ProgramObserveRequest,
  ProgramProjectRequest,
  ProgramReceiptRequest,
  ProgramReconcileRequest,
  ProgramRecoverRequest,
  ProgramReplayRequest,
  ProgramResetWorkspaceRequest,
  ProgramRevokeRequest,
  ProgramRunRequest,
  ProgramSelectRequest,
  ProgramShowRequest,
  ProgramSlotRequest,
  ProgramSubscribeRequest,
} from "./program-client.types.ts";

type CallFn = (
  action: string,
  fields?: ProgramJsonObject,
  options?: ProgramCallOptions,
) => Promise<ProgramJsonValue>;

function sendReceipt(
  call: CallFn,
  verb: "receipt" | "answer",
  request: ProgramReceiptRequest,
  options?: ProgramCallOptions,
): Promise<ProgramJsonValue> {
  return call(
    verb,
    {
      id: request.id,
      receipt: request.receipt,
      ...(request.requestDigest !== undefined && { requestDigest: request.requestDigest }),
      ...(request.operation !== undefined && { operation: request.operation }),
    },
    options,
  );
}

function sendReconcile(
  call: CallFn,
  verb: "reconcile" | "recover",
  request: ProgramReconcileRequest,
  options?: ProgramCallOptions,
): Promise<ProgramJsonValue> {
  return call(
    verb,
    {
      id: request.id,
      ...(request.receipt !== undefined && { receipt: request.receipt }),
      ...(request.requestDigest !== undefined && { requestDigest: request.requestDigest }),
      ...(request.operation !== undefined && { operation: request.operation }),
    },
    options,
  );
}

function buildRunMethods(
  call: CallFn,
): Pick<ProgramClient, "run" | "batch" | "observe" | "receipt" | "reconcile" | "answer" | "recover"> {
  return {
    run: (request: ProgramRunRequest, options?: ProgramCallOptions): Promise<ProgramJsonValue> => {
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
    batch: (request: ProgramBatchRequest, options?: ProgramCallOptions): Promise<ProgramJsonValue> =>
      call(
        "batch",
        {
          id: request.id,
          plan: request.plan,
          ...(request.objective !== undefined && { objective: request.objective }),
          batch: request.batch,
        },
        options,
      ),
    observe: (request: ProgramObserveRequest, options?: ProgramCallOptions): Promise<ProgramJsonValue> =>
      call(
        "observe",
        {
          id: request.id,
          observation: request.observation,
          ...(request.slotId !== undefined && { slotId: request.slotId }),
        },
        options,
      ),
    receipt: (request: ProgramReceiptRequest, options?: ProgramCallOptions): Promise<ProgramJsonValue> =>
      sendReceipt(call, "receipt", request, options),
    reconcile: (request: ProgramReconcileRequest, options?: ProgramCallOptions): Promise<ProgramJsonValue> =>
      sendReconcile(call, "reconcile", request, options),
    answer: (request: ProgramAnswerRequest, options?: ProgramCallOptions): Promise<ProgramJsonValue> =>
      sendReceipt(call, "answer", request, options),
    recover: (request: ProgramRecoverRequest, options?: ProgramCallOptions): Promise<ProgramJsonValue> =>
      sendReconcile(call, "recover", request, options),
  };
}

function buildQueryMethods(call: CallFn): Pick<ProgramClient, "show" | "list" | "cancel" | "replay"> {
  return {
    show: (request: ProgramShowRequest, options?: ProgramCallOptions): Promise<ProgramJsonValue> =>
      call(
        "show",
        { id: request.id, ...(request.slotId !== undefined && { slotId: request.slotId }) },
        options,
      ),
    list: (options?: ProgramCallOptions): Promise<ProgramJsonValue> => call("list", {}, options),
    cancel: (request: ProgramCancelRequest, options?: ProgramCallOptions): Promise<ProgramJsonValue> =>
      call("cancel", { id: request.id }, options),
    replay: (request: ProgramReplayRequest, options?: ProgramCallOptions): Promise<ProgramJsonValue> =>
      call(
        "replay",
        { id: request.id, ...(request.slotId !== undefined && { slotId: request.slotId }) },
        options,
      ),
  };
}

function withSlot(id: string, slotId: string | undefined, extra?: ProgramJsonObject): ProgramJsonObject {
  return {
    id,
    ...extra,
    ...(slotId !== undefined && { slotId }),
  };
}

function buildGovernanceMethods(
  call: CallFn,
): Pick<
  ProgramClient,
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
    menu: (req: ProgramMenuRequest, opt?: ProgramCallOptions): Promise<ProgramJsonValue> =>
      call("menu", withSlot(req.id, req.slotId), opt),
    select: (req: ProgramSelectRequest, opt?: ProgramCallOptions): Promise<ProgramJsonValue> =>
      call(
        "select",
        withSlot(req.id, req.slotId, {
          selection: req.selection,
          ...(req.servedCheckpoint !== undefined && { servedCheckpoint: req.servedCheckpoint }),
        }),
        opt,
      ),
    decisions: (req: ProgramDecisionsRequest, opt?: ProgramCallOptions): Promise<ProgramJsonValue> =>
      call("decisions", withSlot(req.id, req.slotId), opt),
    subscribe: (req: ProgramSubscribeRequest, opt?: ProgramCallOptions): Promise<ProgramJsonValue> =>
      call("subscribe", withSlot(req.id, req.slotId, { profile: req.profile }), opt),
    annotate: (req: ProgramAnnotateRequest, opt?: ProgramCallOptions): Promise<ProgramJsonValue> =>
      call("annotate", withSlot(req.id, req.slotId, { record: req.record }), opt),
    revoke: (req: ProgramRevokeRequest, opt?: ProgramCallOptions): Promise<ProgramJsonValue> =>
      call(
        "revoke",
        withSlot(req.id, req.slotId, { subscriber: req.subscriber, revision: req.revision }),
        opt,
      ),
    awakeable: (request: ProgramAwakeableRequest, options?: ProgramCallOptions): Promise<ProgramJsonValue> =>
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
    keyed: (request: ProgramKeyedRequest, options?: ProgramCallOptions): Promise<ProgramJsonValue> =>
      call(
        "keyed",
        {
          id: request.id,
          scope: request.scope,
          key: request.key,
          event: request.event,
          ...(request.eventId !== undefined && { eventId: request.eventId }),
          payload: request.payload,
        },
        options,
      ),
    resetWorkspace: (
      request: ProgramResetWorkspaceRequest,
      options?: ProgramCallOptions,
    ): Promise<ProgramJsonValue> => call("resetWorkspace", { workspace: request.workspace }, options),
  };
}

type Management = Pick<
  ProgramClient,
  | "inspect"
  | "inventory"
  | "archive"
  | "withdraw"
  | "abandon"
  | "cursors"
  | "project"
  | "attach"
  | "links"
  | "prepare"
  | "ready"
  | "barrier"
  | "activate"
  | "trigger"
  | "cancelChild"
>;

function buildManagementMethods(call: CallFn): Management {
  return {
    inspect: ({ id }: ProgramCancelRequest, options?: ProgramCallOptions): Promise<ProgramJsonValue> =>
      call("inspect", { id }, options),
    inventory: (options?: ProgramCallOptions): Promise<ProgramJsonValue> => call("inventory", {}, options),
    archive: ({ id }: ProgramCancelRequest, options?: ProgramCallOptions): Promise<ProgramJsonValue> =>
      call("archive", { id }, options),
    withdraw: ({ id, slotId }: ProgramSlotRequest, options?: ProgramCallOptions): Promise<ProgramJsonValue> =>
      call("withdraw", { id, slotId }, options),
    abandon: (
      { id, slotId, originalRun }: ProgramAbandonRequest,
      options?: ProgramCallOptions,
    ): Promise<ProgramJsonValue> => call("abandon", { id, slotId, originalRun }, options),
    cursors: ({ id, slotId }: ProgramShowRequest, options?: ProgramCallOptions): Promise<ProgramJsonValue> =>
      call("cursors", { id, slotId }, options),
    project: (
      { id, slotId, projection }: ProgramProjectRequest,
      options?: ProgramCallOptions,
    ): Promise<ProgramJsonValue> => call("project", { id, slotId, projection }, options),
    links: ({ id }: ProgramCancelRequest, options?: ProgramCallOptions): Promise<ProgramJsonValue> =>
      call("links", { id }, options),
    attach: (
      { id, port, trigger, revision, child }: ProgramAttachRequest,
      options?: ProgramCallOptions,
    ): Promise<ProgramJsonValue> => call("attach", { id, port, trigger, revision, child }, options),
    prepare: (request: ProgramEpochRequest, options?: ProgramCallOptions): Promise<ProgramJsonValue> =>
      call("prepare", { ...request }, options),
    ready: (request: ProgramEpochRequest, options?: ProgramCallOptions): Promise<ProgramJsonValue> =>
      call("ready", { ...request }, options),
    barrier: (request: ProgramEpochRequest, options?: ProgramCallOptions): Promise<ProgramJsonValue> =>
      call("barrier", { ...request }, options),
    activate: (request: ProgramEpochRequest, options?: ProgramCallOptions): Promise<ProgramJsonValue> =>
      call("activate", { ...request }, options),
    trigger: (request: ProgramEpochRequest, options?: ProgramCallOptions): Promise<ProgramJsonValue> =>
      call("trigger", { ...request }, options),
    cancelChild: (
      { id, port, trigger, epoch }: ProgramEpochRequest,
      options?: ProgramCallOptions,
    ): Promise<ProgramJsonValue> => call("cancel", { id, port, trigger, epoch }, options),
  };
}

export type { CallFn };
export { buildGovernanceMethods, buildManagementMethods, buildQueryMethods, buildRunMethods };
