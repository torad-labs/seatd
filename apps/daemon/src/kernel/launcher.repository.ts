import type { RealmPolicy } from "./realm.types.ts";

export interface RealmReference {
  readonly run: string;
  readonly id: string;
  readonly revision: number;
}

/** Non-secret identity of one launch. A replacement changes only child and generation. */
export interface LaunchLineage {
  readonly launch: string;
  readonly realm: RealmReference;
  readonly parent: RealmReference | null;
  readonly child: string;
  readonly boot: string | null;
}

export interface SenderEvidence {
  readonly pid: number;
  readonly start: string;
  readonly launch?: string;
  readonly child?: string;
  readonly generation?: number;
  readonly realm?: RealmReference;
}

/** A launcher stays put through replacement. Its registration token identifies a seat, not its controller. */
export interface LauncherBinding {
  readonly seat: string;
  readonly lineage?: LaunchLineage;
  /** The daemon launched this receiver itself. Its descendants have no daemon grant unless `realmPolicy` grants one. */
  readonly managedSource?: string;
  /** Explicit K2 realm grants, owned children, and workspace boundary for a scoped child realm. */
  readonly realmPolicy?: RealmPolicy;
  readonly tokenDigest: string;
  readonly secret: string;
  readonly scope: string | null;
  readonly launcherPid: number | null;
  readonly launcherStart: string | null;
  readonly launcherVersion: number | null;
  readonly generation: number;
  readonly isReplacing?: boolean;
  readonly childPid: number | null;
  readonly childStart: string | null;
  readonly workDir?: string;
  readonly hostSession?: string;
}

export interface LauncherRepository {
  list(): readonly LauncherBinding[];
  scoped(): readonly LauncherBinding[];
  forPid(pid: number): readonly LauncherBinding[];
  get(seat: string): LauncherBinding | undefined;
  put(binding: LauncherBinding): void;
  remove(seat: string): void;
}
