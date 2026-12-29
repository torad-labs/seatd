import type { SeatdClient } from "@seatd/client/seatd-client";
import type { WorkingFolder } from "@seatd/client/working-folder";
import type { TtyPort } from "../adapters/tty/tty.adapter.ts";
import type { CliEnvironment } from "../cli/cli-environment.types.ts";
import type { TopCommand } from "../cli/top-command.policy.ts";
import type { Look } from "../style/look.policy.ts";
import type { TopView } from "./top-frame.types.ts";
import type { TopScreen } from "./top-screen.service.ts";

/** What the view runs on. */
interface TopRun {
  readonly command: TopCommand;
  readonly environment: CliEnvironment;
  readonly rootFlag: string | undefined;
  /** The terminal's look; the view keeps its width at the terminal's own. */
  readonly look: Look;
  readonly tty: TtyPort;
  readonly screen: TopScreen;
}

/** What changes while the view runs. */
interface Live {
  view: TopView;
  client: SeatdClient | undefined;
  places: Map<string, WorkingFolder>;
  lost: string | undefined;
  said: string | undefined;
  timer: ReturnType<typeof setTimeout> | undefined;
  /** A tick is under way, which arms the next one when it ends. */
  isTicking: boolean;
  isAttached: boolean;
  isEnded: boolean;
  removers: (() => void)[];
  end(exitCode: number): void;
}

export type { Live, TopRun };
