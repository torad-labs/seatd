/**
 * Self-contained types for the program channel on `seatd.sock`.
 * Zero workspace-relative imports so Splice mods and external integrations can consume directly.
 */

type WorkflowJsonPrimitive = string | number | boolean | null;
type WorkflowJsonValue = WorkflowJsonPrimitive | WorkflowJsonObject | readonly WorkflowJsonValue[];
interface WorkflowJsonObject {
  readonly [key: string]: WorkflowJsonValue | undefined;
}

interface WorkflowAuth {
  readonly token: string;
  readonly role?: string;
}

type WorkflowAuthProvider = WorkflowAuth | (() => WorkflowAuth | Promise<WorkflowAuth>);

type WorkflowClientErrorCode = "connect" | "disconnected" | "timeout" | "aborted" | "protocol" | "refused";

interface WorkflowCallOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

interface WorkflowClientOptions {
  /** Only explicit standalone legacy servers speak unprefixed frames. */
  readonly transport?: "mux" | "dedicated";
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

type WorkflowRunRequest =
  | {
      readonly id: string;
      readonly argv: readonly string[];
      readonly cwd: string;
      readonly plan?: never;
      readonly objective?: never;
      readonly subject?: never;
    }
  | {
      readonly argv?: never;
      readonly cwd?: never;
      readonly id: string;
      readonly plan: WorkflowJsonObject;
      readonly objective?: WorkflowJsonObject;
      readonly subject?: string;
    };

interface WorkflowBatchRequest {
  readonly id: string;
  readonly plan: WorkflowJsonObject;
  readonly objective: WorkflowJsonObject;
  readonly batch: WorkflowJsonObject;
}

interface WorkflowObserveRequest {
  readonly id: string;
  readonly observation: WorkflowJsonObject;
  readonly slotId?: string;
}

interface WorkflowAnswerRequest {
  readonly id: string;
  readonly receipt: WorkflowJsonObject;
  readonly requestDigest?: string;
  readonly operation?: string;
}

interface WorkflowRecoverRequest {
  readonly id: string;
  readonly receipt?: WorkflowJsonObject;
  readonly requestDigest?: string;
  readonly operation?: string;
}

interface WorkflowShowRequest {
  readonly id: string;
  readonly slotId?: string;
}

interface WorkflowCancelRequest {
  readonly id: string;
}

interface WorkflowReplayRequest {
  readonly id: string;
  readonly slotId?: string;
}

interface WorkflowMenuRequest {
  readonly id: string;
}

interface WorkflowSelectRequest {
  readonly id: string;
  readonly selection: WorkflowJsonObject;
  readonly servedCheckpoint?: string;
}

interface WorkflowDecisionsRequest {
  readonly id: string;
}

interface WorkflowSubscribeRequest {
  readonly id: string;
  readonly profile: WorkflowJsonObject;
}

interface WorkflowAnnotateRequest {
  readonly id: string;
  readonly record: WorkflowJsonObject;
}

interface WorkflowDeltasRequest {
  readonly id: string;
  readonly subscriber: string;
  readonly revision: number;
  readonly after: number;
  readonly limit: number;
}

interface WorkflowDeltasPage {
  readonly deltas: readonly WorkflowJsonObject[];
  readonly through: number;
  readonly gaps?: readonly WorkflowJsonObject[];
  readonly hasMore?: boolean;
}

interface WorkflowAckRequest {
  readonly id: string;
  readonly subscriber: string;
  readonly revision: number;
  readonly through: number;
}

interface WorkflowRevokeRequest {
  readonly id: string;
  readonly subscriber: string;
  readonly revision: number;
}

interface WorkflowAwakeableRequest {
  readonly id: string;
  readonly awakeableId: string;
  readonly payload: WorkflowJsonValue;
  readonly callbackToken?: string;
}

interface WorkflowKeyedRequest {
  readonly id: string;
  readonly scope: string;
  readonly key: string;
  readonly event: string;
  readonly payload: WorkflowJsonObject;
}

interface WorkflowResetWorkspaceRequest {
  readonly workspace: string;
}

interface WorkflowStreamDeltasRequest {
  readonly id: string;
  readonly subscriber: string;
  readonly revision: number;
  readonly after?: number;
}

interface WorkflowStreamDeltasOptions extends WorkflowCallOptions {
  readonly limit?: number;
  readonly shouldAck?: boolean;
}

interface WorkflowSlotRequest {
  readonly id: string;
  readonly slotId: string;
}
interface WorkflowAbandonRequest extends WorkflowSlotRequest {
  readonly originalRun: string;
}
interface WorkflowProjectRequest extends WorkflowShowRequest {
  readonly projection: { readonly consumer: string; readonly through: number };
}
interface WorkflowLinkRequest {
  readonly id: string;
  readonly port: string;
  readonly trigger: string;
}
interface WorkflowAttachRequest extends WorkflowLinkRequest {
  readonly revision: number;
  readonly child: WorkflowJsonObject;
}
interface WorkflowEpochRequest extends WorkflowLinkRequest {
  readonly epoch: number;
}

interface WorkflowProgramClient {
  inspect(request: WorkflowCancelRequest, options?: WorkflowCallOptions): Promise<WorkflowJsonValue>;
  inventory(options?: WorkflowCallOptions): Promise<WorkflowJsonValue>;
  archive(request: WorkflowCancelRequest, options?: WorkflowCallOptions): Promise<WorkflowJsonValue>;
  withdraw(request: WorkflowSlotRequest, options?: WorkflowCallOptions): Promise<WorkflowJsonValue>;
  abandon(request: WorkflowAbandonRequest, options?: WorkflowCallOptions): Promise<WorkflowJsonValue>;
  cursors(request: WorkflowShowRequest, options?: WorkflowCallOptions): Promise<WorkflowJsonValue>;
  project(request: WorkflowProjectRequest, options?: WorkflowCallOptions): Promise<WorkflowJsonValue>;
  attach(request: WorkflowAttachRequest, options?: WorkflowCallOptions): Promise<WorkflowJsonValue>;
  links(request: WorkflowCancelRequest, options?: WorkflowCallOptions): Promise<WorkflowJsonValue>;
  prepare(request: WorkflowEpochRequest, options?: WorkflowCallOptions): Promise<WorkflowJsonValue>;
  ready(request: WorkflowEpochRequest, options?: WorkflowCallOptions): Promise<WorkflowJsonValue>;
  barrier(request: WorkflowEpochRequest, options?: WorkflowCallOptions): Promise<WorkflowJsonValue>;
  activate(request: WorkflowEpochRequest, options?: WorkflowCallOptions): Promise<WorkflowJsonValue>;
  trigger(request: WorkflowEpochRequest, options?: WorkflowCallOptions): Promise<WorkflowJsonValue>;
  cancelChild(request: WorkflowEpochRequest, options?: WorkflowCallOptions): Promise<WorkflowJsonValue>;
  reconcile(request: WorkflowRecoverRequest, options?: WorkflowCallOptions): Promise<WorkflowJsonValue>;
  readonly socketPath: string;
  call(
    action: string,
    fields?: WorkflowJsonObject,
    options?: WorkflowCallOptions,
  ): Promise<WorkflowJsonValue>;
  run(request: WorkflowRunRequest, options?: WorkflowCallOptions): Promise<WorkflowJsonValue>;
  batch(request: WorkflowBatchRequest, options?: WorkflowCallOptions): Promise<WorkflowJsonValue>;
  observe(request: WorkflowObserveRequest, options?: WorkflowCallOptions): Promise<WorkflowJsonValue>;
  answer(request: WorkflowAnswerRequest, options?: WorkflowCallOptions): Promise<WorkflowJsonValue>;
  recover(request: WorkflowRecoverRequest, options?: WorkflowCallOptions): Promise<WorkflowJsonValue>;
  show(request: WorkflowShowRequest, options?: WorkflowCallOptions): Promise<WorkflowJsonValue>;
  list(options?: WorkflowCallOptions): Promise<WorkflowJsonValue>;
  cancel(request: WorkflowCancelRequest, options?: WorkflowCallOptions): Promise<WorkflowJsonValue>;
  replay(request: WorkflowReplayRequest, options?: WorkflowCallOptions): Promise<WorkflowJsonValue>;
  menu(request: WorkflowMenuRequest, options?: WorkflowCallOptions): Promise<WorkflowJsonValue>;
  select(request: WorkflowSelectRequest, options?: WorkflowCallOptions): Promise<WorkflowJsonValue>;
  decisions(request: WorkflowDecisionsRequest, options?: WorkflowCallOptions): Promise<WorkflowJsonValue>;
  subscribe(request: WorkflowSubscribeRequest, options?: WorkflowCallOptions): Promise<WorkflowJsonValue>;
  annotate(request: WorkflowAnnotateRequest, options?: WorkflowCallOptions): Promise<WorkflowJsonValue>;
  deltas(request: WorkflowDeltasRequest, options?: WorkflowCallOptions): Promise<WorkflowDeltasPage>;
  streamDeltas(
    request: WorkflowStreamDeltasRequest,
    options?: WorkflowStreamDeltasOptions,
  ): AsyncGenerator<WorkflowDeltasPage, void, void>;
  ack(request: WorkflowAckRequest, options?: WorkflowCallOptions): Promise<WorkflowJsonValue>;
  revoke(request: WorkflowRevokeRequest, options?: WorkflowCallOptions): Promise<WorkflowJsonValue>;
  awakeable(request: WorkflowAwakeableRequest, options?: WorkflowCallOptions): Promise<WorkflowJsonValue>;
  keyed(request: WorkflowKeyedRequest, options?: WorkflowCallOptions): Promise<WorkflowJsonValue>;
  resetWorkspace(
    request: WorkflowResetWorkspaceRequest,
    options?: WorkflowCallOptions,
  ): Promise<WorkflowJsonValue>;
}

export type {
  WorkflowAbandonRequest,
  WorkflowAckRequest,
  WorkflowAnnotateRequest,
  WorkflowAnswerRequest,
  WorkflowAttachRequest,
  WorkflowAuth,
  WorkflowAuthProvider,
  WorkflowAwakeableRequest,
  WorkflowBatchRequest,
  WorkflowCallOptions,
  WorkflowCancelRequest,
  WorkflowClientErrorCode,
  WorkflowClientOptions,
  WorkflowDecisionsRequest,
  WorkflowDeltasPage,
  WorkflowDeltasRequest,
  WorkflowEpochRequest,
  WorkflowJsonObject,
  WorkflowJsonPrimitive,
  WorkflowJsonValue,
  WorkflowKeyedRequest,
  WorkflowLinkRequest,
  WorkflowMenuRequest,
  WorkflowObserveRequest,
  WorkflowProgramClient,
  WorkflowProjectRequest,
  WorkflowRecoverRequest,
  WorkflowReplayRequest,
  WorkflowResetWorkspaceRequest,
  WorkflowRevokeRequest,
  WorkflowRunRequest,
  WorkflowSelectRequest,
  WorkflowShowRequest,
  WorkflowSlotRequest,
  WorkflowStreamDeltasOptions,
  WorkflowStreamDeltasRequest,
  WorkflowSubscribeRequest,
};
