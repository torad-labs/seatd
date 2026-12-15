import type { AbsolutePath } from "#kernel/absolute-path.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { IsolationIdentity } from "./seat-isolation.types.ts";
import type { SeatLaunch } from "./seat-launch-tag.policy.ts";
/** The seat a process runs, as the spawn knows it before the process starts. */
export interface SeatOwner {
  readonly isolation?: IsolationIdentity | undefined;
  readonly shouldRemainOnExit?: boolean | undefined;
  readonly seat: SeatName;
  /** The token the process carries in its environment, which the next daemon accepts again. */
  readonly token: string;
  readonly isShell: boolean;
  /** Identifies one automatic restoration across crashes, before its episode opens. */
  readonly recoveryAttempt?: string | undefined;
  /** What the caller asked the launch for, which the daemon that takes the seat over keeps. */
  readonly launch?: SeatLaunch | undefined;
}

/** What a tag holds: the seat, and the launch the transcript lookup reads where the process works from. */
export interface SeatTag extends SeatOwner {
  readonly env?: Readonly<Record<string, string>>;
  readonly executable: AbsolutePath;
  readonly args: readonly string[];
  readonly cwd: AbsolutePath;
}
