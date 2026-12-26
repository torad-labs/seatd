/** A launcher stays put through replacement. Its registration token identifies a seat, not its controller. */
export interface LauncherBinding {
  readonly seat: string;
  readonly tokenDigest: string;
  readonly secret: string;
  readonly scope: string | null;
  readonly launcherPid: number | null;
  readonly launcherStart: string | null;
  readonly launcherVersion: number | null;
  readonly generation: number;
  readonly childPid: number | null;
  readonly childStart: string | null;
}

export interface LauncherRepository {
  get(seat: string): LauncherBinding | undefined;
  put(binding: LauncherBinding): void;
  remove(seat: string): void;
}
