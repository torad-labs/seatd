import type { JsonObject } from "@seatd/protocol/json-value.types";

type Scalar = string | boolean | number;
type ScalarMap = Readonly<Record<string, Scalar>>;

interface SignalMapping extends JsonObject {
  readonly when: Scalar;
  readonly label: string;
  readonly value?: number;
}

interface SignalDecision extends JsonObject {
  readonly kind: string;
  readonly role: string;
  readonly checkpoint: string;
}

interface Credit extends JsonObject {
  readonly via: "operation.decision";
  readonly role: string;
  readonly policy: "isolated@1" | "shared@1" | "weighted@1" | "transfer@1";
  readonly weights?: Readonly<Record<string, number>>;
}

/** Binding-owned descriptor, not part of the operational plan. */
interface Rule extends JsonObject {
  readonly on: string;
  readonly issuer: string;
  readonly suite: string;
  readonly translate: Readonly<Record<string, string>>;
  readonly label: string;
  readonly values: Readonly<Record<string, number>>;
  readonly credit: Credit;
}

interface SignalRule extends JsonObject {
  readonly profile?: Rule;
  readonly id: string;
  readonly action: string;
  readonly source: "receipt" | "annotation";
  readonly kind?: string;
  readonly field: string;
  readonly values: readonly SignalMapping[];
  readonly units: string;
  readonly decision?: SignalDecision;
  readonly required?: true;
}

interface SubscriptionAddress {
  readonly run: string;
  readonly subscriber: string;
  readonly revision: number;
}

interface SignalSubscription extends SubscriptionAddress {
  readonly fields: readonly string[];
  readonly retention: number;
  readonly signals: readonly SignalRule[];
}

interface ReactionTapDelta {
  readonly affectedLabels?: readonly string[];
  readonly restriction?: "restricted-decision" | "restricted-effect" | "restricted-report";
  /** Populated only by the authorized tap, from committed application edges. */
  readonly causality?: readonly SignalRecipient[];
  readonly source: "reaction";
  readonly cursor: number;
  readonly seq: number;
  readonly sign: 1;
  readonly fields: ScalarMap;
}

interface AnnotationTapDelta {
  /** Binding labels contradicted by this correction, derived from the admitted translations. */
  readonly affectedLabels?: readonly string[];
  readonly source: "annotation";
  readonly cursor: number;
  readonly sign: 1 | -1;
  readonly status: "accepted" | "disputed";
  readonly key: string;
  readonly version: number;
  readonly operation: string;
  readonly kind: string;
  readonly fields: ScalarMap;
}

type TapDelta = ReactionTapDelta | AnnotationTapDelta;

interface TapGap {
  readonly from: number;
  readonly through: number;
}

interface TapDeltaPage {
  readonly acknowledged: number;
  readonly head: number;
  readonly through: number;
  readonly gap?: TapGap;
  readonly deltas: readonly TapDelta[];
}

interface TapDeltaRequest extends SubscriptionAddress {
  readonly after: number;
  readonly limit: number;
}

interface TapAckRequest extends SubscriptionAddress {
  readonly through: number;
}

interface TapDeltaSource {
  deltas(request: TapDeltaRequest): Promise<TapDeltaPage>;
  ack(request: TapAckRequest): Promise<{ readonly acknowledged: number }>;
}

interface SignalSubject {
  readonly rule: string;
  readonly operation: string;
  readonly version: number;
  readonly subject: string;
  readonly units: string;
}

interface SignalRecipient {
  readonly mode?: string;
  readonly path?: "subject" | "contributor";
  readonly id: string;
  readonly actor: string;
  readonly role: string;
  readonly checkpoint: string;
}

type SignalRecordValue =
  | { readonly kind: "label"; readonly label: string }
  | { readonly kind: "exclusion"; readonly reason: string }
  | {
      readonly kind: "allocation";
      readonly label: string;
      readonly value: number;
      readonly recipient: SignalRecipient;
    };

type SignalChange = SignalSubject &
  SignalRecordValue & {
    readonly cursor: number;
    readonly sign: 1 | -1;
    readonly id: string;
  };

interface SignalGap {
  readonly reason: string;
  readonly operation?: string;
  readonly rule?: string;
  readonly from?: number;
  readonly through?: number;
}

interface AllocationPage {
  readonly isReady: boolean;
  readonly through: number;
  readonly head: number;
  readonly changes: readonly SignalChange[];
  readonly gaps: readonly SignalGap[];
}

interface AllocationQuery extends SubscriptionAddress {
  readonly after: number;
  readonly limit: number;
}

interface IngestResult {
  readonly fetched: number;
  readonly through: number;
  readonly head: number;
  readonly acknowledged: number;
  readonly hasGap: boolean;
}

interface SignalStore {
  register(subscription: SignalSubscription): void;
  cursor(address: SubscriptionAddress): number;
  ingestPage(address: SubscriptionAddress, page: TapDeltaPage): void;
  markAcknowledged(address: SubscriptionAddress, through: number): void;
  acknowledged(address: SubscriptionAddress): number;
  page(query: AllocationQuery): AllocationPage;
}

export type {
  AllocationPage,
  AllocationQuery,
  AnnotationTapDelta,
  IngestResult,
  ReactionTapDelta,
  Rule,
  Scalar,
  ScalarMap,
  SignalChange,
  SignalDecision,
  SignalGap,
  SignalMapping,
  SignalRecipient,
  SignalRecordValue,
  SignalRule,
  SignalStore,
  SignalSubject,
  SignalSubscription,
  SubscriptionAddress,
  TapAckRequest,
  TapDelta,
  TapDeltaPage,
  TapDeltaRequest,
  TapDeltaSource,
  TapGap,
};
