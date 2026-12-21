import type { FakeAgy } from "./_acp-fake.ts";
import type { AgentVariant, Held } from "./_acp-model-config.ts";
import type { ConfigEvent } from "./_acp-model-config-event.ts";
import type { ModelReads } from "./_acp-model-reads.ts";
import type { TraceEvent } from "./_acp-model-trace.ts";
import type { AcpAnswer, JsonRecord } from "./acp.types.ts";

/*
 * One `agy` the session model launched, the prompts and changes it holds, and the world every launch of a session
 * shares (`_acp-model-launch.ts`).
 */

interface OpenPrompt {
  readonly prompt: number;
  readonly answer: PromiseWithResolvers<AcpAnswer>;
}

interface Launch {
  readonly index: number;
  readonly agent: FakeAgy;
  readonly running: OpenPrompt[];
  readonly written: { readonly open: OpenPrompt; readonly answer: AcpAnswer }[];
  readonly unread: JsonRecord[];
  readonly held: Held;
  readonly opening: PromiseWithResolvers<AcpAnswer>[];
  hasTakenPrompt: boolean;
  readonly changing: {
    readonly done: PromiseWithResolvers<AcpAnswer>;
    readonly answer: AcpAnswer;
    readonly asked?: ConfigEvent | undefined;
  }[];
  isStopping: boolean;
  isClosed: boolean;
  hasExited: boolean;
}

interface LaunchWorld {
  readonly launches: Launch[];
  readonly trace: TraceEvent[];
  promptCount: number;
  canStart: boolean;
  isOpenSlow: boolean;
  readonly agentVariant: AgentVariant;
  readonly reads: ModelReads;
}

export type { Launch, LaunchWorld, OpenPrompt };
