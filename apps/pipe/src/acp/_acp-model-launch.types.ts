import type { FakeAgy } from "./_acp-fake-connection.ts";
import type { ModelReads } from "./_acp-model-reads.ts";
import type { TraceEvent } from "./_acp-model-trace.ts";
import type { AgentAnswer } from "./acp.types.ts";
import type { AgyNews } from "./agy-connection.types.ts";

/*
 * One `agy` the session model launched, the prompts and opens it holds, and the world every launch of a session
 * shares (`_acp-model-launch.ts`).
 */

interface OpenPrompt {
  readonly prompt: number;
  readonly answer: PromiseWithResolvers<AgentAnswer>;
}

interface HeldOpen {
  readonly done: PromiseWithResolvers<AgentAnswer>;
  answer(): AgentAnswer;
}

/** The model and level one launch of `agy` holds. */
interface Held {
  model: string;
  effort: string;
}

interface Launch {
  readonly index: number;
  readonly agent: FakeAgy;
  /** The prompts of the turn `agy` is in, which end together. */
  readonly running: OpenPrompt[];
  readonly unread: AgyNews[];
  readonly held: Held;
  readonly opening: HeldOpen[];
  isClosed: boolean;
  hasExited: boolean;
}

interface LaunchWorld {
  readonly launches: Launch[];
  readonly trace: TraceEvent[];
  promptCount: number;
  canStart: boolean;
  isOpenSlow: boolean;
  /** `agy` has work running in the background, which a change of model or effort would end. */
  isBusy: boolean;
  readonly reads: ModelReads;
}

export type { Held, HeldOpen, Launch, LaunchWorld, OpenPrompt };
