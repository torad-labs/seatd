/**
 * Self-contained types for the program channel on `seatd.sock`.
 * Zero workspace-relative imports so Splice mods and external integrations can consume directly.
 */

type ProgramJsonPrimitive = string | number | boolean | null;
type ProgramJsonValue = ProgramJsonPrimitive | ProgramJsonObject | readonly ProgramJsonValue[];
interface ProgramJsonObject {
  readonly [key: string]: ProgramJsonValue | undefined;
}

interface ProgramAuth {
  readonly token: string;
  readonly role?: string;
}

type ProgramClientErrorCode = "connect" | "disconnected" | "timeout" | "aborted" | "protocol" | "refused";

interface ProgramCallOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

interface ProgramClientOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

/**
 * If tools left by a failed cleanup hold a resource, `take` stops them and `wait` waits for release.
 * Omit to return `waitingOn` without starting.
 */
type ProgramOnHeld = "take" | "wait";

type ProgramRunRequest =
  | {
      readonly id: string;
      readonly argv: readonly string[];
      readonly cwd: string;
      readonly plan?: never;
      readonly objective?: never;
      readonly subject?: never;
      readonly input?: never;
      readonly signals?: never;
    }
  | {
      readonly argv?: never;
      readonly cwd?: never;
      readonly id: string;
      readonly plan: ProgramJsonObject;
      readonly objective?: ProgramJsonObject | undefined;
      readonly subject?: string | undefined;
      readonly input?: ProgramJsonObject | undefined;
      readonly signals?: string | undefined;
      readonly onHeld?: ProgramOnHeld;
    };

interface ProgramBatchRequest {
  readonly id: string;
  readonly plan: ProgramJsonObject;
  readonly objective?: ProgramJsonObject | undefined;
  readonly batch: ProgramJsonObject;
  readonly signals?: string | undefined;
  readonly onHeld?: ProgramOnHeld;
}

interface ProgramObserveRequest {
  readonly id: string;
  readonly observation: ProgramJsonObject;
  readonly slotId?: string;
}

interface ProgramAnswerRequest {
  readonly id: string;
  readonly receipt: ProgramJsonObject;
  readonly requestDigest?: string;
  readonly operation?: string;
}
type ProgramReceiptRequest = ProgramAnswerRequest;

interface ProgramRecoverRequest {
  readonly id: string;
  readonly receipt?: ProgramJsonObject;
  readonly requestDigest?: string;
  readonly operation?: string;
  readonly onHeld?: ProgramOnHeld;
}
type ProgramReconcileRequest = ProgramRecoverRequest;

interface ProgramTakeRequest {
  readonly id: string;
}

interface ProgramShowRequest {
  readonly id: string;
  readonly slotId?: string;
}

interface ProgramCancelRequest {
  readonly id: string;
}

interface ProgramReplayRequest {
  readonly id: string;
  readonly slotId?: string;
}

interface ProgramMenuRequest {
  readonly id: string;
  readonly slotId?: string | undefined;
}

interface ProgramSelectRequest {
  readonly id: string;
  readonly selection: ProgramJsonObject;
  readonly servedCheckpoint?: string | undefined;
  readonly slotId?: string | undefined;
}

interface ProgramDecisionsRequest {
  readonly id: string;
  readonly slotId?: string | undefined;
}

interface ProgramSubscribeRequest {
  readonly id: string;
  readonly profile: ProgramJsonObject;
  readonly slotId?: string | undefined;
}

interface ProgramAnnotateRequest {
  readonly id: string;
  readonly record: ProgramJsonObject;
  readonly slotId?: string | undefined;
}

interface ProgramDeltasRequest {
  readonly id: string;
  readonly subscriber: string;
  readonly revision: number;
  readonly after: number;
  readonly limit: number;
  readonly slotId?: string | undefined;
}

interface ProgramDeltasPage {
  readonly deltas: readonly ProgramJsonObject[];
  /** The last position this page covers, also when the reader may see none of its changes. */
  readonly through: number;
  readonly head: number;
  readonly gaps?: readonly ProgramJsonObject[];
}

interface ProgramAckRequest {
  readonly id: string;
  readonly subscriber: string;
  readonly revision: number;
  readonly through: number;
  readonly slotId?: string | undefined;
}

interface ProgramRevokeRequest {
  readonly id: string;
  readonly subscriber: string;
  readonly revision: number;
  readonly slotId?: string | undefined;
}

interface ProgramAwakeableRequest {
  readonly id: string;
  readonly awakeableId: string;
  readonly payload: ProgramJsonValue;
  readonly callbackToken?: string;
}

interface ProgramKeyedRequest {
  /** Source delivery identity. Equal payloads may belong to different occurrences. */
  readonly eventId?: string;
  readonly id: string;
  readonly scope: string;
  readonly key: string;
  readonly event: string;
  readonly payload: ProgramJsonObject;
}

interface ProgramResetWorkspaceRequest {
  readonly workspace: string;
}

interface ProgramSlotRequest {
  readonly id: string;
  readonly slotId: string;
}
interface ProgramAbandonRequest extends ProgramSlotRequest {
  readonly originalRun: string;
}
interface ProgramProjectRequest extends ProgramShowRequest {
  readonly projection: { readonly consumer: string; readonly through: number };
}
interface ProgramLinkRequest {
  readonly id: string;
  readonly port: string;
  readonly trigger: string;
}
interface ProgramAttachRequest extends ProgramLinkRequest {
  readonly revision: number;
  readonly child: ProgramJsonObject;
}
interface ProgramEpochRequest extends ProgramLinkRequest {
  readonly epoch: number;
}

interface ProgramClient {
  inspect(request: ProgramCancelRequest, options?: ProgramCallOptions): Promise<ProgramJsonValue>;
  inventory(options?: ProgramCallOptions): Promise<ProgramJsonValue>;
  archive(request: ProgramCancelRequest, options?: ProgramCallOptions): Promise<ProgramJsonValue>;
  withdraw(request: ProgramSlotRequest, options?: ProgramCallOptions): Promise<ProgramJsonValue>;
  abandon(request: ProgramAbandonRequest, options?: ProgramCallOptions): Promise<ProgramJsonValue>;
  cursors(request: ProgramShowRequest, options?: ProgramCallOptions): Promise<ProgramJsonValue>;
  project(request: ProgramProjectRequest, options?: ProgramCallOptions): Promise<ProgramJsonValue>;
  attach(request: ProgramAttachRequest, options?: ProgramCallOptions): Promise<ProgramJsonValue>;
  links(request: ProgramCancelRequest, options?: ProgramCallOptions): Promise<ProgramJsonValue>;
  prepare(request: ProgramEpochRequest, options?: ProgramCallOptions): Promise<ProgramJsonValue>;
  ready(request: ProgramEpochRequest, options?: ProgramCallOptions): Promise<ProgramJsonValue>;
  barrier(request: ProgramEpochRequest, options?: ProgramCallOptions): Promise<ProgramJsonValue>;
  activate(request: ProgramEpochRequest, options?: ProgramCallOptions): Promise<ProgramJsonValue>;
  trigger(request: ProgramEpochRequest, options?: ProgramCallOptions): Promise<ProgramJsonValue>;
  cancelChild(request: ProgramEpochRequest, options?: ProgramCallOptions): Promise<ProgramJsonValue>;
  readonly socketPath: string;
  call(action: string, fields?: ProgramJsonObject, options?: ProgramCallOptions): Promise<ProgramJsonValue>;
  run(request: ProgramRunRequest, options?: ProgramCallOptions): Promise<ProgramJsonValue>;
  batch(request: ProgramBatchRequest, options?: ProgramCallOptions): Promise<ProgramJsonValue>;
  observe(request: ProgramObserveRequest, options?: ProgramCallOptions): Promise<ProgramJsonValue>;
  receipt(request: ProgramReceiptRequest, options?: ProgramCallOptions): Promise<ProgramJsonValue>;
  reconcile(request: ProgramReconcileRequest, options?: ProgramCallOptions): Promise<ProgramJsonValue>;
  answer(request: ProgramAnswerRequest, options?: ProgramCallOptions): Promise<ProgramJsonValue>;
  recover(request: ProgramRecoverRequest, options?: ProgramCallOptions): Promise<ProgramJsonValue>;
  /** Stop tools left by a failed cleanup and resume the waiting run or batch. */
  take(request: ProgramTakeRequest, options?: ProgramCallOptions): Promise<ProgramJsonValue>;
  show(request: ProgramShowRequest, options?: ProgramCallOptions): Promise<ProgramJsonValue>;
  list(options?: ProgramCallOptions): Promise<ProgramJsonValue>;
  cancel(request: ProgramCancelRequest, options?: ProgramCallOptions): Promise<ProgramJsonValue>;
  replay(request: ProgramReplayRequest, options?: ProgramCallOptions): Promise<ProgramJsonValue>;
  menu(request: ProgramMenuRequest, options?: ProgramCallOptions): Promise<ProgramJsonValue>;
  select(request: ProgramSelectRequest, options?: ProgramCallOptions): Promise<ProgramJsonValue>;
  decisions(request: ProgramDecisionsRequest, options?: ProgramCallOptions): Promise<ProgramJsonValue>;
  subscribe(request: ProgramSubscribeRequest, options?: ProgramCallOptions): Promise<ProgramJsonValue>;
  annotate(request: ProgramAnnotateRequest, options?: ProgramCallOptions): Promise<ProgramJsonValue>;
  deltas(request: ProgramDeltasRequest, options?: ProgramCallOptions): Promise<ProgramDeltasPage>;
  ack(request: ProgramAckRequest, options?: ProgramCallOptions): Promise<ProgramJsonValue>;
  revoke(request: ProgramRevokeRequest, options?: ProgramCallOptions): Promise<ProgramJsonValue>;
  awakeable(request: ProgramAwakeableRequest, options?: ProgramCallOptions): Promise<ProgramJsonValue>;
  keyed(request: ProgramKeyedRequest, options?: ProgramCallOptions): Promise<ProgramJsonValue>;
  resetWorkspace(
    request: ProgramResetWorkspaceRequest,
    options?: ProgramCallOptions,
  ): Promise<ProgramJsonValue>;
}

export type {
  ProgramAbandonRequest,
  ProgramAckRequest,
  ProgramAnnotateRequest,
  ProgramAnswerRequest,
  ProgramAttachRequest,
  ProgramAuth,
  ProgramAwakeableRequest,
  ProgramBatchRequest,
  ProgramCallOptions,
  ProgramCancelRequest,
  ProgramClient,
  ProgramClientErrorCode,
  ProgramClientOptions,
  ProgramDecisionsRequest,
  ProgramDeltasPage,
  ProgramDeltasRequest,
  ProgramEpochRequest,
  ProgramJsonObject,
  ProgramJsonPrimitive,
  ProgramJsonValue,
  ProgramKeyedRequest,
  ProgramLinkRequest,
  ProgramMenuRequest,
  ProgramObserveRequest,
  ProgramOnHeld,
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
  ProgramTakeRequest,
};
