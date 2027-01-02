import type { Observation } from "../run/evidence.policy.ts";
import type { Request } from "../run/reactions.policy.ts";
import type { SubprogramRuntime } from "../run/subprogram.types.ts";
import type { HeldRecovery, StandsBehind } from "./held-recovery.types.ts";
import type { Command } from "./program-router.ts";

interface Host {
  signal: AbortSignal;
  shouldDeferRestore?: boolean;
  wakeDeadline?(run: string): void;
  changed(run: string): void;
  failed(error: unknown): void;
}
type ContinueRun = (request: Request) => Promise<void>;
type CancelDisplacedAttachment = (request: Request) => Promise<void>;
type CloseOpenAttachments = (parentRun: string) => Promise<void>;

interface AttachmentHandlers {
  readonly cancelDisplaced?: CancelDisplacedAttachment;
  readonly closeOpenLinksOf?: CloseOpenAttachments;
}

interface Controller {
  isActive(id: string): boolean;
  observe(run: string, fact: Observation): void;
  bindAttachments(continuation: ContinueRun, handlers?: AttachmentHandlers): void;
  bindSubprograms(subprograms: SubprogramRuntime): void;
  restore(): void;
  submit(command: Command): Promise<unknown> | undefined;
  deliverKeyed(command: Command, onCommitted: () => void): Promise<void>;
  wake(id: string): void;
  /** Finishes the failed cleanup of a settled run. Answers what still holds it, or nothing once it holds nothing. */
  recoverHeld: HeldRecovery["recover"];
  /** Finishes the cleanup of every settled run whose tools the daemon has since seen end. Stops nothing. */
  sweepHeld: HeldRecovery["sweep"];
  /** What a run that has not started stands behind: workspaces that earlier runs' failed cleanups hold. */
  standsBehind(run: string): readonly StandsBehind[];
}

export type {
  AttachmentHandlers,
  CancelDisplacedAttachment,
  CloseOpenAttachments,
  ContinueRun,
  Controller,
  Host,
};
