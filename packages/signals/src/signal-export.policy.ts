import type { NativeSample } from "./signal-consumption.sqlite.ts";

/** Supplied by the native capture reader, not parsed from terminal text. */
interface NativeSpan extends Readonly<Record<"terminal", boolean>> {
  readonly sample?: NativeSample;
  readonly run: string;
  readonly operation: string;
  readonly subject: string;
  readonly version: number;
  readonly reference: string;
  readonly decision: string;
  readonly checkpoint: string;
  readonly context: string;
  readonly route: string;
  readonly tokenizer: string;
  readonly template: string;
  readonly prompt: readonly number[];
  readonly generated: readonly number[];
  readonly mask: readonly boolean[];
  readonly behavior?: {
    readonly checkpoint: string;
    readonly revision: string;
    readonly sampled: readonly number[];
    readonly logProbabilities: readonly number[];
  };
}

interface OutcomeGrant extends Readonly<Record<"revoked", boolean>> {
  readonly consumer: string;
  readonly allocation: string;
  readonly purpose: "outcome";
  readonly split: string;
  readonly run: string;
  readonly operation: string;
  readonly subject: string;
  readonly version: number;
  readonly decision: string;
  readonly checkpoint: string;
}

interface ExportGrant extends Readonly<Record<"revoked" | "allowTokens" | "allowBehavior", boolean>> {
  readonly sample?: NativeSample;
  readonly consumer: string;
  readonly allocation: string;
  readonly purpose: "demonstration" | "on-policy";
  readonly split: string;
  readonly run: string;
  readonly operation: string;
  readonly subject: string;
  readonly version: number;
  readonly reference: string;
  readonly decision: string;
  readonly checkpoint: string;
  readonly context: string;
  readonly route: string;
  readonly tokenizer: string;
  readonly template: string;
  readonly vocabulary: number;
  readonly behaviorRevision?: string;
}

type ExportExclusion =
  | "revoked"
  | "restricted-use"
  | "token-permission"
  | "unverified-native-span"
  | "behavior-permission"
  | "unverified-behavior";

type ExportEligibility =
  | { readonly eligible: false; readonly reason: ExportExclusion }
  | { readonly eligible: true; readonly reference: string };

function validIds(ids: readonly number[], vocabulary: number): boolean {
  return (
    Array.isArray(ids) &&
    ids.length > 0 &&
    ids.every((id: number) => Number.isSafeInteger(id) && id >= 0 && id < vocabulary)
  );
}

function exactSpan(grant: ExportGrant, span: NativeSpan): boolean {
  const pins = [
    "run",
    "operation",
    "subject",
    "reference",
    "decision",
    "checkpoint",
    "context",
    "route",
    "tokenizer",
    "template",
  ] as const;
  return (
    pins.every(
      (pin) => typeof grant[pin] === "string" && grant[pin].trim() !== "" && grant[pin] === span[pin],
    ) &&
    Number.isSafeInteger(grant.version) &&
    grant.version > 0 &&
    grant.version === span.version &&
    span.terminal === true &&
    Number.isSafeInteger(grant.vocabulary) &&
    validIds(span.prompt, grant.vocabulary) &&
    validIds(span.generated, grant.vocabulary) &&
    Array.isArray(span.mask) &&
    span.mask.length === span.generated.length &&
    span.mask.every((value: unknown) => typeof value === "boolean") &&
    span.mask.includes(true)
  );
}

function behaviorAligned(grant: ExportGrant, span: NativeSpan): boolean {
  const { behavior, generated } = span;
  if (
    !behavior ||
    grant.behaviorRevision === undefined ||
    grant.behaviorRevision.trim() === "" ||
    behavior.revision !== grant.behaviorRevision ||
    behavior.checkpoint !== grant.checkpoint
  ) {
    return false;
  }
  const { sampled, logProbabilities } = behavior;
  return (
    Array.isArray(sampled) &&
    sampled.length === generated.length &&
    generated.every((id, index) => sampled[index] === id) &&
    Array.isArray(logProbabilities) &&
    logProbabilities.length === generated.length &&
    logProbabilities.every((value: number) => Number.isFinite(value) && value <= 0)
  );
}

/** Token-level gate only. Native group membership and scheduled consumption are independent. */
function exportEligibility(grant: ExportGrant | OutcomeGrant, span?: NativeSpan): ExportEligibility {
  if (grant.revoked !== false) {
    return { eligible: false, reason: "revoked" };
  }
  if (grant.purpose === "outcome" && grant.split === "train" && span === undefined) {
    return { eligible: true, reference: grant.allocation };
  }
  if (
    grant.split !== "train" ||
    grant.purpose === "outcome" ||
    !["demonstration", "on-policy"].includes(grant.purpose)
  ) {
    return { eligible: false, reason: "restricted-use" };
  }
  if (grant.allowTokens !== true) {
    return { eligible: false, reason: "token-permission" };
  }
  if (!(span && exactSpan(grant, span))) {
    return { eligible: false, reason: "unverified-native-span" };
  }
  if (grant.purpose === "on-policy") {
    if (grant.allowBehavior !== true) {
      return { eligible: false, reason: "behavior-permission" };
    }
    if (!behaviorAligned(grant, span)) {
      return { eligible: false, reason: "unverified-behavior" };
    }
  }
  return { eligible: true, reference: span.reference };
}

export type { ExportEligibility, ExportGrant, NativeSpan, OutcomeGrant };
export { exportEligibility };
