import type { SpawnOptions } from "./spawn-options.ts";

export type IsolationMode = "ephemeral" | "openshell";
export type CleanupStatus = "active" | "pending" | "reclaimed" | "failed" | "quarantined";

export interface IsolationSummary {
  readonly mode: IsolationMode;
  readonly resourceId: string;
  readonly profile?: string;
  readonly cleanupStatus: CleanupStatus;
  readonly reason?: string;
}

export interface IsolationQuery {
  readonly seat?: string;
  readonly resourceId?: string;
}
export interface IsolatedLaunch extends SpawnOptions {
  readonly seat: string;
  readonly mode: IsolationMode;
  readonly profile?: string;
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly label?: string;
}
