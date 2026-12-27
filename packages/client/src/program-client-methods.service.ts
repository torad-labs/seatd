import type {
  ProgramAnnotateRequest,
  ProgramAnswerRequest,
  ProgramAwakeableRequest,
  ProgramBatchRequest,
  ProgramCallOptions,
  ProgramCancelRequest,
  ProgramClient,
  ProgramDecisionsRequest,
  ProgramJsonObject,
  ProgramJsonValue,
  ProgramKeyedRequest,
  ProgramMenuRequest,
  ProgramObserveRequest,
  ProgramReceiptRequest,
  ProgramReconcileRequest,
  ProgramRecoverRequest,
  ProgramReplayRequest,
  ProgramResetWorkspaceRequest,
  ProgramRevokeRequest,
  ProgramRunRequest,
  ProgramSelectRequest,
  ProgramShowRequest,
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
        { id: request.id, plan: request.plan, objective: request.objective, batch: request.batch },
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
    menu: (request: ProgramMenuRequest, options?: ProgramCallOptions): Promise<ProgramJsonValue> =>
      call("menu", { id: request.id }, options),
    select: (request: ProgramSelectRequest, options?: ProgramCallOptions): Promise<ProgramJsonValue> =>
      call(
        "select",
        {
          id: request.id,
          selection: request.selection,
          ...(request.servedCheckpoint !== undefined && { servedCheckpoint: request.servedCheckpoint }),
        },
        options,
      ),
    decisions: (request: ProgramDecisionsRequest, options?: ProgramCallOptions): Promise<ProgramJsonValue> =>
      call("decisions", { id: request.id }, options),
    subscribe: (request: ProgramSubscribeRequest, options?: ProgramCallOptions): Promise<ProgramJsonValue> =>
      call("subscribe", { id: request.id, profile: request.profile }, options),
    annotate: (request: ProgramAnnotateRequest, options?: ProgramCallOptions): Promise<ProgramJsonValue> =>
      call("annotate", { id: request.id, record: request.record }, options),
    revoke: (request: ProgramRevokeRequest, options?: ProgramCallOptions): Promise<ProgramJsonValue> =>
      call("revoke", { id: request.id, subscriber: request.subscriber, revision: request.revision }, options),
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

export type { CallFn };
export { buildGovernanceMethods, buildQueryMethods, buildRunMethods };
