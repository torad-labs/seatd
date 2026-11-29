import type { SeatdClient } from "@seatd/client/seatd-client";
import type { Workspace } from "@seatd/protocol/workspace.types";
import type { TtyPort } from "../adapters/tty/tty.adapter.ts";
import type { CliEnvironment } from "../cli/cli-environment.types.ts";

interface WorkspaceSessionOptions {
  readonly workspace: Workspace;
  readonly client: SeatdClient;
  readonly tty: TtyPort;
  readonly environment: CliEnvironment;
  readonly prefix: string;
  readonly isReadOnly: boolean;
  readonly windowId?: string | undefined;
  readonly paneId?: string | undefined;
  open(): Promise<SeatdClient>;
}

interface WorkspaceSessionState {
  hasEnded: boolean;
  isHelp: boolean;
  isRefreshing: boolean;
}

export type { WorkspaceSessionOptions, WorkspaceSessionState };
