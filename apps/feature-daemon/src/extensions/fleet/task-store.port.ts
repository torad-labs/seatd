import type { FleetTask } from "@seatd/protocol/fleet";
import type { FleetIntervention } from "@seatd/protocol/fleet-fields";

import type { failureKindOf } from "#features/messaging/delivery.policy.ts";
import type { sizeRefusalOf } from "#features/messaging/messaging-verbs.handler.ts";
import type { EpisodeRepository } from "#features/seats/episode.repository.ts";
import type { FeatureServices } from "#server/feature-ports.port.ts";
import type { ManagedIo, ManagedStore } from "./managed.port.ts";

export interface ManagedDeps {
  readonly features: Pick<FeatureServices, "seats" | "access" | "messaging">;
  readonly episodes: EpisodeRepository;
  readonly io: ManagedIo;
  readonly sizeRefusalOf: typeof sizeRefusalOf;
  readonly failureKindOf: typeof failureKindOf;
  store(shouldCreate: boolean): TaskStore | undefined;
  readonly peerSupport: "live" | "legacy" | "unavailable";
  allowsPeer(pid: number, start: string): boolean;
  now(): number;
  note(kind: string, id: string): void;
}

export interface StoredTask {
  readonly task: FleetTask;
  /** Task-local current-work sequence; private to the ledger and the seat's own view. */
  readonly revision: number;
  readonly isArchived: boolean;
}

/** Only the latest attempt can be visible or hold a claim. Archived attempts remain addressable. */
export interface TaskStore extends ManagedStore {
  transaction<T>(run: () => T): T;
  list(): readonly FleetTask[];
  interventions(): readonly FleetIntervention[];
  recordIntervention(entry: FleetIntervention): void;
  get(id: string, attempt?: number): StoredTask | undefined;
  active(seatId: string): FleetTask | undefined;
  save(task: FleetTask, mode: "claimed" | "visible" | "archived", options: { revision: number }): void;
}
