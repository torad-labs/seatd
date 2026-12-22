import type { FleetTask } from "@seatd/protocol/fleet";
import type { FleetIntervention } from "@seatd/protocol/fleet-fields";

import type { sizeRefusalOf } from "#features/messaging/messaging-verbs.handler.ts";
import type { EpisodeRepository } from "#features/seats/episode.repository.ts";
import type { FeatureServices } from "#server/feature-ports.port.ts";
import type { ManagedIo, ManagedStore } from "./managed.port.ts";

export interface ManagedDeps {
  readonly features: Pick<FeatureServices, "seats" | "access" | "messaging" | "sessions">;
  readonly episodes: EpisodeRepository;
  readonly io: ManagedIo;
  readonly sizeRefusalOf: typeof sizeRefusalOf;
  store(shouldCreate: boolean): TaskStore | undefined;
  now(): number;
  note(kind: string, id: string): void;
}

export interface StoredTask {
  readonly task: FleetTask;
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
  save(task: FleetTask, mode: "claimed" | "visible" | "archived"): void;
}
