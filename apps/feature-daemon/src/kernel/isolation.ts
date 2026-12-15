export type IsolationMode = "ephemeral" | "openshell";
export type CleanupStatus = "active" | "pending" | "reclaimed" | "failed" | "quarantined";
export type IsolationState =
  | "reserved"
  | "provisioning"
  | "owned"
  | "active"
  | "retiring"
  | "reconciling"
  | "reclaimed"
  | "failed"
  | "quarantined";

export interface IsolationSummary {
  readonly mode: IsolationMode;
  readonly resourceId: string;
  readonly profile?: string;
  readonly cleanupStatus: CleanupStatus;
  readonly reason?: string;
}

export type IsolationStatus = IsolationSummary & {
  readonly launchSeat: string;
  readonly currentSeat?: string;
  readonly episodeId?: number;
  readonly lifecycleState: IsolationState;
  readonly providerPhase?: string;
  readonly hasConfirmedProviderReadiness: boolean;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly reclaimedAtMs?: number;
};
