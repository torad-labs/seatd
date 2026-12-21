import type { JsonObject } from "@seatd/protocol/json-value.types";
import type {
  PipeFactEvidence,
  PipeGapReason,
  PipeProcessCoverage,
  PipeProcessUse,
} from "@seatd/protocol/pipe-stream-v2.types";

type PipeJournalHealthKind = "active" | "degraded" | "unhealthy" | "sealing" | "sealed" | "closedUnsealed";

type PipeJournalState =
  | {
      readonly kind: "active";
      readonly openDescriptors: number;
      readonly consecutiveAppendFailures: number;
      readonly hasGap: boolean;
    }
  | {
      readonly kind: "degraded";
      readonly openDescriptors: number;
      readonly consecutiveAppendFailures: number;
      readonly lastFailure: string;
      readonly hasGap: boolean;
    }
  | {
      readonly kind: "unhealthy";
      readonly openDescriptors: number;
      readonly reason: string;
      readonly hasGap: boolean;
    }
  | {
      readonly kind: "sealing";
      readonly openDescriptors: number;
      readonly isUnhealthy: boolean;
      readonly hasGap: boolean;
      readonly exitCode: number;
    }
  | {
      readonly kind: "sealed";
      readonly exitCode: number;
      readonly hasGap: boolean;
      readonly closedSeq: number;
    }
  | {
      readonly kind: "closedUnsealed";
      readonly exitCode: number;
      readonly reason: string;
      readonly hasGap: boolean;
      readonly closedSeq: number | undefined;
    };

type PipeJournalInput =
  | { readonly kind: "descriptorOpened" }
  | { readonly kind: "descriptorSettled" }
  | { readonly kind: "frameCommitted"; readonly seq: number; readonly isGap: boolean }
  | { readonly kind: "appendFailed"; readonly reason: string; readonly isPersistent: boolean }
  | { readonly kind: "beginSeal"; readonly exitCode: number }
  | {
      readonly kind: "closedCommitted";
      readonly seq: number;
      readonly exitCode: number;
      readonly isSealed: boolean;
    };

type PipeJournalEffect =
  | { readonly kind: "recordGap"; readonly reason: PipeGapReason; readonly detail: string }
  | { readonly kind: "stopInputAdmission"; readonly reason: string }
  | { readonly kind: "markPipeUnhealthy"; readonly reason: string }
  | { readonly kind: "commitClosed"; readonly exitCode: number; readonly isSealed: boolean }
  | {
      readonly kind: "rejected";
      readonly event: PipeJournalInput["kind"];
      readonly state: PipeJournalHealthKind;
    };

interface PipeJournalTransition {
  readonly state: PipeJournalState;
  readonly effects: readonly PipeJournalEffect[];
}

interface PipeIdentityMapping {
  readonly v: 2;
  readonly source: string;
  readonly child: number;
  readonly driverGeneration: number;
  readonly seat: string | undefined;
  readonly parentSource?: string;
  readonly episode: string | undefined;
  readonly catalogRev: number;
  readonly health: PipeJournalHealthKind;
  readonly isSealed: boolean;
  readonly lastSeq: number;
  readonly updatedAt: number;
}

interface PipeIdentityPatch {
  readonly child?: number;
  readonly driverGeneration?: number;
  readonly seat?: string;
  readonly parentSource?: string;
  readonly episode?: string;
  readonly catalogRev?: number;
}

interface PipeConsumerWatermark {
  readonly consumer: string;
  readonly ackSeq: number;
  readonly updatedAt: number;
}

interface PipeOpenEntity {
  readonly id: string;
  readonly child: number;
  readonly generation: number;
  readonly catalogRev: number;
  readonly status: string;
  readonly openedSeq: number;
  readonly updatedSeq: number;
  readonly evidence: PipeFactEvidence;
  readonly parents: readonly string[];
  readonly payload: JsonObject;
}

interface PipeOpenProcess {
  readonly pid: number;
  readonly parentPid: number | null;
  readonly child: number;
  readonly command: string;
  readonly cwd: string | undefined;
  readonly coverage: PipeProcessCoverage;
  readonly startedSeq: number;
  readonly use: PipeProcessUse | undefined;
}

interface PipeStreamSnapshot {
  readonly atSeq: number;
  readonly identity: PipeIdentityMapping;
  readonly health: PipeJournalHealthKind;
  readonly isSealed: boolean;
  readonly hasGap: boolean;
  readonly turns: readonly PipeOpenEntity[];
  readonly prompts: readonly PipeOpenEntity[];
  readonly tasks: readonly PipeOpenEntity[];
  readonly processes: readonly PipeOpenProcess[];
  readonly watermarks: Readonly<Record<string, PipeConsumerWatermark>>;
}

export type {
  PipeConsumerWatermark,
  PipeIdentityMapping,
  PipeIdentityPatch,
  PipeJournalEffect,
  PipeJournalHealthKind,
  PipeJournalInput,
  PipeJournalState,
  PipeJournalTransition,
  PipeOpenEntity,
  PipeOpenProcess,
  PipeStreamSnapshot,
};
