import type { IsolatedLaunch, IsolationQuery, IsolationSummary } from "@seatd/protocol/isolation.types";
import type { AbsolutePath } from "#kernel/absolute-path.ts";
import type { IsolationStatus } from "#kernel/isolation.ts";
import type { ScopeName } from "#kernel/scope-name.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type {
  IsolationIdentity,
  LaunchProgram,
  OpenShellProfile,
  ProviderObservation,
  RetirementEvidence,
  Sandbox,
  Workspace,
} from "./seat-isolation.types.ts";

export interface WorkspaceFiles {
  plan(id: string): Workspace;
  create(id: string, record: (workspace: Workspace) => void): void;
  remove(id: string, workspace: Workspace): void;
}

export interface IsolationFiles {
  read(): unknown;
  executable(path: string): void;
  policy(path: string): { readonly parsed: unknown; readonly hash: string };
  digest(text: string): string;
}

export interface OpenShell {
  preflight(spec: Sandbox, signal: AbortSignal): Promise<void>;
  program(spec: Sandbox, argv: readonly string[]): LaunchProgram;
  inspect(spec: Sandbox): Promise<ProviderObservation | undefined>;
  remove(spec: Sandbox, beforeDelete: () => void): Promise<void>;
  verifyDeletion(spec: Sandbox): Promise<void>;
}

export interface ResourceBinding {
  readonly resourceId: string;
  readonly launchSeat: string;
  readonly episodeId: number;
  readonly holderInstance?: string | undefined;
  readonly holderTerminalId?: number | undefined;
  readonly scopeName?: ScopeName | undefined;
}

export interface SeatIsolation {
  reload(): void;
  plan(
    seat: SeatName,
    args: IsolatedLaunch,
  ): {
    readonly identity: IsolationIdentity;
    readonly cwd: AbsolutePath;
    readonly env: Readonly<Record<string, string>>;
  };
  reserve(
    seat: SeatName,
    identity: IsolationIdentity,
    options: { readonly outputLog: AbsolutePath | undefined },
  ): void;
  /** The file the resource's launch copies its output to, if it asked for one. */
  outputLogOf(id: string): AbsolutePath | undefined;
  provision(identity: IsolationIdentity): Promise<void>;
  program(identity: IsolationIdentity, scope: ScopeName | undefined): LaunchProgram | undefined;
  activate(binding: ResourceBinding): void;
  adopt(input: {
    readonly identity: IsolationIdentity | undefined;
    readonly seat: SeatName;
    readonly episodeId: number | undefined;
    readonly terminal: number;
    readonly holderInstance: string | undefined;
    readonly cwd: AbsolutePath;
    readonly isDuplicate: boolean;
    readonly scope: ScopeName | undefined;
  }): boolean;
  unrecognized(instance: string | undefined, terminal: number): void;
  recover(): Promise<void>;
  awaitExit(id: string): void;
  fail(id: string): Promise<void>;
  ended(id: string, outcome: RetirementEvidence): void;
  rename(id: string, to: SeatName): void;
  declared(seat: SeatName): boolean;
  cancel(seat: SeatName): string | undefined;
  isCancelled(id: string): boolean;
  pending(seat: SeatName): boolean;
  summary(id: string): IsolationSummary;
  status(query: IsolationQuery): Promise<readonly IsolationStatus[]>;
  reconcile(query: IsolationQuery): Promise<readonly IsolationStatus[]>;
  beginDrain(): void;
  drain(): Promise<void>;
}
export interface ProfileSource {
  reload(): void;
  get(name: string): OpenShellProfile | undefined;
}
