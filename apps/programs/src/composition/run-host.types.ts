import type { Observation } from "../run/evidence.policy.ts";
import type { Request } from "../run/reactions.policy.ts";
import type { SubprogramRuntime } from "../run/subprogram.types.ts";
import type { Command } from "./program-router.ts";

interface Host {
  signal: AbortSignal;
  shouldDeferRestore?: boolean;
  changed(run: string): void;
  failed(error: unknown): void;
}
type ContinueRun = (request: Request) => Promise<void>;
type CancelDisplacedAttachment = (request: Request) => Promise<void>;

interface Controller {
  observe(run: string, fact: Observation): void;
  bindAttachments(continuation: ContinueRun, cancelDisplaced?: CancelDisplacedAttachment): void;
  bindSubprograms(subprograms: SubprogramRuntime): void;
  restore(): void;
  submit(command: Command): Promise<unknown> | undefined;
  wake(id: string): void;
}

export type { CancelDisplacedAttachment, ContinueRun, Controller, Host };
