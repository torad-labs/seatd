import type { AdapterCatalog, AdapterFact } from "@seatd/protocol/pipe-interfaces.types";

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

interface AttemptMeterTotals {
  readonly attemptId: string;
  readonly owner: string;
  readonly workId?: string;
  readonly turnsOpened: number;
  readonly turnsEnded: number;
  readonly tokens: number;
  readonly spendUsd: number;
  readonly timeMs: number;
  readonly contextTokens: number | undefined;
  readonly openQuestions: number;
  readonly openApprovals: number;
  readonly humanWaitMs: number;
  readonly provenances: readonly string[];
}

interface MeterSnapshot {
  readonly activeOwner: SeatOwnerBinding | undefined;
  readonly generation: number;
  readonly attempts: Readonly<Record<string, AttemptMeterTotals | undefined>>;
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

interface FleetMeterOptions {
  readonly catalog: AdapterCatalog;
  readonly initialOwner?: SeatOwnerBinding;
  readonly baselineMode?: "observe-first" | "zero";
}

interface FleetMeterConsumer {
  setActiveOwner(binding: SeatOwnerBinding | undefined): void;
  updateCatalog(catalog: AdapterCatalog): void;
  seedBaseline(key: BaselineKey, value: number): void;
  recordTurnEntry(fact: AdapterFact): SeatOwnerBinding | undefined;
  consumeFact(fact: AdapterFact, at: number): boolean;
  /** Another program runs: what the one before it still asked is over, and its window is not the new one's. */
  replaced(generation: number, at: number): void;
  totalsOf(attemptId: string, at?: number): AttemptMeterTotals | undefined;
  snapshot(at?: number): MeterSnapshot;
}

export type {
  AttemptMeterTotals,
  BaselineKey,
  FleetMeterConsumer,
  FleetMeterOptions,
  MeterRejection,
  MeterSnapshot,
  MeterUsageRecord,
  SeatOwnerBinding,
};
