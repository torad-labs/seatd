import type { JsonRecord, JsonValue } from "./acp.types.ts";
import type { CardOutcome } from "./acp-card-decision.policy.ts";
import type { PendingElicitation, PendingOwnQuestion } from "./acp-elicitation.types.ts";
import type { LiveSession } from "./acp-open.service.ts";

/*
 * The parts of a `seatd-pipe --agy` session's state (`AcpSessionState` in `acp-session-mcp.service.ts`) that are its
 * own small records: a permission question and an MCP call waiting on Desktop, what `agy` was served of a relayed
 * server, and the wakeup coordinator's hooks.
 */

/** A server's tools, page by page. */
interface ToolListing {
  /** The page it began with, which says whose listing it is: a later page only adds to it. */
  readonly firstPage: JsonRecord;
  /** The tools of every page. */
  readonly toolsListResult: JsonRecord;
}

/** What this session's loopback last listed to `agy` of a relayed server's tools, and when. */
interface RelayedListing extends ToolListing {
  readonly at: number;
}

type PendingPermission =
  | {
      readonly kind: "permission";
      /** `agy`'s id for the call the card asks about, by which it is answered. */
      readonly callId: string;
      /** The subagent whose call it is: the parent's conversation never tells its result. None for the session's own. */
      readonly subagent: string | undefined;
      readonly inputKey: string;
      readonly toolUseId: string;
      /** The call as its MCP call will be known (`desktopCallKey`), when it is one of a tool Desktop serves. */
      readonly desktopCallKey?: string | undefined;
      /** What Desktop's hook put in place of that call's arguments. */
      readonly desktopInput?: JsonRecord | undefined;
      /** Whether Desktop's rules deny the call now, so an approval given after a newer deny is refused. */
      readonly isDeniedNow?: (() => boolean) | undefined;
    }
  | {
      /** A card of the translator's own (`acp-own-card.service.ts`), about a call of a tool Desktop serves. */
      readonly kind: "own";
      readonly inputKey: string;
      readonly toolUseId: string;
      resolve(outcome: CardOutcome): void;
    }
  | PendingElicitation
  | PendingOwnQuestion;

interface PendingMcpCall {
  readonly rpcId: JsonValue | undefined;
  readonly deferred: PromiseWithResolvers<JsonRecord | undefined>;
}

/** A call of a hook of Desktop's that it has not answered yet (`acp-desktop-check.service.ts`). */
interface PendingHookCall {
  /** The call the hook checks, by the id Desktop knows it by. */
  readonly toolUseId: string;
  settle(response: JsonRecord): void;
}

/** What `agy` asked the person while a turn's end was being written, and how it leaves (`acp-waiting-asks.service.ts`). */
interface WaitingAsk {
  /** The call `agy` asks about, by which it may withdraw the question. */
  readonly callId: string;
  /** A subagent made the call. */
  readonly isSubagents: boolean;
  ask(): void;
  /** Tells `agy` that nobody will answer. */
  refuse(): void;
}

interface WakeupHooks {
  beforeUserTurn(): void;
  /** A person's turn ended and Desktop was told so: tells unread notice and drains post-turn driver updates. */
  onUserTurnEnded(options?: { readonly isAnswered?: boolean }): void;
  /** True while an unsolicited `agy` wakeup turn is actively running between user turns. */
  isSelfTurnActive(): boolean;
  /** True when the last `agy` did in the person's turn was to say words of its own: its reply. */
  hasSaidReply(): boolean;
  /** Ends the running Desktop turn immediately if a reply step already arrived and background work now holds it. */
  onTurnReadyToEnd(): void;
  /** Desktop says whether it holds a person's message: one that waits ends a self-turn, or the turn at its reply. */
  onHostMessageWaiting(isWaiting: boolean): void;
  /** Desktop wrote a message line: a person's typed one is the message Desktop held, if it held one, now given. */
  onHostMessage(line: JsonRecord): void;
  /** Reads what `agy` has written of the turn so far, so a compaction or reply tail is drawn before the turn's end. */
  beforeTurnEnd(options?: { readonly isNativeReplyEnd?: boolean }): Promise<void>;
  afterUserTurn(): Promise<void>;
  /** `agy` answered the prompt it held after its turn ended at the reply: nothing more of that turn can come. */
  onHeldPromptAnswered(): void;
  /** Reads what `agy` has written of the transcript now; resolves once it has. */
  reconcileNow(): Promise<void>;
  onInterrupt(): void;
  /** `agy` asks the person something in this session, after all it said before. */
  onAgentAsk(ask?: WaitingAsk): void;
}

/** The wakeup coordinator in full: the session's hooks, and what the live session and its updates give it. */
interface WakeupCoordinator extends WakeupHooks {
  attachLive(live: LiveSession): void;
  /** `agy` is gone, or the session closes: its watcher and timers stop, and a turn of its own that is open ends. */
  detachLive(): void;
  onTurnUpdate(update: JsonRecord): void;
  onUnsolicitedUpdate(update: JsonRecord): void;
  /**
   * The session is about to close: what was withheld as the start of a reply the driver owed is drawn while it still
   * can be.
   */
  drawWithheld(): void;
}

/** Where the session's folders are, each as spelled and as it really was when it was bound. */
interface BoundPlaces {
  /** The folder it works in: bound as it is first asked for, and again when the person moves the session. */
  work?: readonly string[];
  /** The folders it was launched with and those added since. */
  given?: readonly string[];
  /** Those of Desktop's last `permissions` write. */
  granted?: readonly string[];
}

export type {
  BoundPlaces,
  PendingHookCall,
  PendingMcpCall,
  PendingPermission,
  RelayedListing,
  ToolListing,
  WaitingAsk,
  WakeupCoordinator,
  WakeupHooks,
};
