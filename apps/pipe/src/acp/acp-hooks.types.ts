import type { JsonRecord, ToolCard } from "./acp.types.ts";

/*
 * What one `seatd-pipe --acp` session keeps of its Claude Code settings hooks between events: whether SessionStart
 * ran (SessionEnd pairs with it), the chain the observing hooks run on in order, what SessionStart gave the model,
 * each typed prompt's UserPromptSubmit verdict, and the tool calls whose PostToolUse has not run.
 */

/** What UserPromptSubmit's hooks decided about one prompt. */
type PromptVerdict =
  | { readonly kind: "allow"; readonly context: string | undefined }
  | { readonly kind: "block"; readonly reason: string; readonly error?: string };

/** A typed prompt's UserPromptSubmit run: its verdict once the hooks finished, and the promise of it. */
interface PromptAdmission {
  verdict: PromptVerdict | undefined;
  readonly settled: Promise<PromptVerdict>;
  /** Whether UserPromptSubmit hooks decide it; a line only a mode change holds runs none. */
  readonly hasPromptHooks: boolean;
  /** Whether it still waits for the mode change its hooks run after; cleared once that change is in. */
  readonly progress: { isAwaitingMode: boolean };
}

interface HookSessionState {
  /** SessionStart was begun, so it never runs twice and SessionEnd runs at close. */
  hasStarted: boolean;
  /** Resolved once SessionStart's hooks finished: no UserPromptSubmit hook runs before them, as in Claude Code. */
  readonly started: PromiseWithResolvers<void>;
  /** Serialize hooks once eligible; a mode wait must not hold up the hook that can interrupt its turn. */
  submitting: Promise<void>;
  /** EOF waits for all verdicts, including prompts still waiting for a mode. */
  admitting: Promise<void>;
  /** Each tool call's hooks and each Stop run one after another on this chain, which SessionEnd waits for. */
  observed: Promise<void>;
  /** What SessionStart's hooks gave the model, sent with the session's next prompt. */
  pendingContext: string | undefined;
  /** Each typed prompt's UserPromptSubmit run, by its stdin line, which a re-queued steer keeps. */
  readonly admissions: WeakMap<JsonRecord, PromptAdmission>;
  /** The turn's tool calls whose PreToolUse ran and whose PostToolUse has not. */
  readonly openTools: Map<string, ToolCard>;
  /** The text of the turn's last assistant message so far, for Stop's `last_assistant_message`. */
  lastAssistantText: string;
  /** `async` hooks still running; only shutdown waits for them, within SessionEnd's budget. */
  readonly backgroundRuns: Set<Promise<void>>;
  /** Aborted once shutdown's budget is spent: every hook still running is killed and none starts after. */
  readonly ending: AbortController;
}

export type { HookSessionState, PromptAdmission, PromptVerdict };
