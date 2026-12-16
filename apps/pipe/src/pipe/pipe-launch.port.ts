import type { SeatdClient } from "@seatd/client/seatd-client";
import type { Result } from "@seatd/protocol/protocol-result";
import type { Environment } from "@seatd/protocol/variable-names";
import type { DesktopBridge } from "./pipe-desktop.port.ts";

interface PipeProcessBindings {
  readonly desktop: DesktopBridge;
  appendRecordLine(filePath: string, text: string): void;
  connectToDaemon(input: {
    readonly env: Environment;
    readonly rootFlag: string | undefined;
  }): Promise<Result<SeatdClient, { readonly reason: string }>>;
  sessionIdOfPid(env: Environment, pid: number): Promise<string | undefined>;
  hasTranscript(input: {
    readonly env: Environment;
    readonly cwd: string;
    readonly sessionId: string;
  }): Promise<boolean>;
}

/** The translator modes and host bindings selected by the executable's composition entry. */
interface PipeCommandBindings {
  readonly process: PipeProcessBindings;
  runAcp(argv: readonly string[]): Promise<number>;
  /** The hook `agy` runs before a schedule or a command (`acp/acp-launch-witness.adapter.ts`). */
  runAcpLaunchHook(argv: readonly string[]): Promise<number>;
  /** What a launch shim asks for its own start (`acp/acp-launch-start.adapter.ts`). */
  runAcpLaunchStart(argv: readonly string[]): number;
  runCodex(argv: readonly string[]): Promise<number>;
  runSyncAgy(argv: readonly string[]): Promise<void>;
}

export type { PipeCommandBindings, PipeProcessBindings };
