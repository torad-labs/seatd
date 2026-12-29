import type { AbsolutePath } from "#kernel/absolute-path.ts";
import type { IsolationMode, IsolationStatus } from "#kernel/isolation.ts";
import type { ScopeName } from "#kernel/scope-name.ts";

export type RetirementEvidence = "confirmed" | "scope_unconfirmed" | "exit_unconfirmed";

export interface Workspace {
  readonly mode: "ephemeral";
  readonly root: string;
  readonly fsDev?: string;
  readonly fsIno?: string;
}

export interface OpenShellProfile {
  readonly executable: AbsolutePath;
  readonly configDir?: string;
  readonly home: string;
  readonly gateway: string;
  readonly workspace: string;
  readonly image: string;
  readonly policy: string;
  readonly policyHash: string;
  readonly provisionTimeoutSeconds: number;
  readonly teardownTimeoutSeconds: number;
  readonly configRevision: string;
}

export interface Sandbox extends OpenShellProfile {
  readonly mode: "openshell";
  readonly sandboxName: string;
  readonly ownershipMarker: string;
  readonly remoteObjectId?: string;
}

export type Resource = IsolationStatus & {
  readonly configRevision: string;
  readonly pinnedBackendSpec: Workspace | Sandbox;
  readonly holderInstance?: string | undefined;
  readonly holderTerminalId?: number;
  readonly isHeldLaunch?: boolean;
  readonly containment?: "systemd" | "session" | undefined;
  readonly scopeName?: ScopeName;
  readonly hasRequestedDeletion?: boolean;
  readonly hasStartedLaunch?: boolean;
  readonly hasVerifiedLocalStop?: boolean;
  /**
   * The file the launch copies its output to, opened again by the daemon that takes the seat over. It is kept here
   * because an earlier daemon refuses an isolated tag with a field it does not know.
   */
  readonly outputLog?: AbsolutePath | undefined;
};

export interface IsolationIdentity {
  readonly resourceId: string;
  readonly isolationMode: IsolationMode;
  readonly profileName?: string;
  readonly argv: readonly string[];
}

export interface ProviderObservation {
  readonly id: string;
  readonly phase: string;
  readonly isReady: boolean;
  readonly isPending: boolean;
  readonly hasCleanupError: boolean;
}

export interface LaunchProgram {
  readonly executable: AbsolutePath;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
}
