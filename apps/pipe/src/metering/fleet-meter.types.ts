interface SeatOwnerBinding {
  readonly attemptId: string;
  readonly owner: string;
  readonly workId?: string;
}

interface MeterUsageRecord {
  readonly measurementId: string;
  readonly attemptId: string;
  readonly owner: string;
  readonly workId?: string;
  readonly generation: number;
  readonly scope: string;
  readonly measurement: "context" | "spend" | "tokens" | "time";
  readonly mode: "cumulative" | "incremental" | "snapshot";
  readonly unit: string;
  readonly quantity: number;
  readonly delta: number;
  readonly provenance: string;
}

interface MeterRejection {
  readonly factId: string;
  readonly name: string;
  readonly reason: string;
}

interface SeatMeterTotals {
  readonly turnsEnded: number;
  readonly tokens: number;
  readonly spendUsd: number;
  readonly contextTokens: number | undefined;
  readonly openQuestions: number;
  readonly openApprovals: number;
  readonly humanWaitMs: number;
}

interface MeterSnapshot {
  readonly records: readonly MeterUsageRecord[];
  readonly rejections: readonly MeterRejection[];
}

interface BaselineKey {
  readonly generation: number;
  readonly scope: string;
  readonly measurement: "spend" | "tokens" | "time";
  readonly unit: string;
  readonly provenance: string;
}

export type {
  BaselineKey,
  MeterRejection,
  MeterSnapshot,
  MeterUsageRecord,
  SeatMeterTotals,
  SeatOwnerBinding,
};
