import type { JsonRecord, JsonValue } from "./acp.types.ts";
import type { PendingElicitation } from "./acp-elicitation.types.ts";
import type { LiveSession } from "./acp-open.service.ts";

/*
 * The parts of a `seatd-pipe --acp` session's state (`AcpSessionState` in `acp-session-mcp.service.ts`) that are its
 * own small records: a permission question and an MCP call waiting on Desktop, what `agy` was served of a relayed
 * server, and the wakeup coordinator's hooks.
 */

/** The last `tools/list` this session's loopback answered `agy` for a relayed server: when, and each tool's size. */
interface RelayedListing {
  readonly at: number;
  /** The server's tool list as the loopback served it to this `agy`. */
  readonly toolsListResult: JsonRecord;
}

type PendingPermission =
  | {
      readonly kind: "permission";
      readonly agyRequestId: JsonValue;
      readonly options: readonly JsonValue[];
      readonly inputKey: string;
      readonly toolUseId: string;
      readonly placeKey?: string | undefined;
    }
  | {
      readonly kind: "place";
      readonly inputKey: string;
      readonly toolUseId: string;
      resolve(decision: true | string): void;
    }
  | {
      readonly kind: "change";
      readonly inputKey: string;
      readonly toolUseId: string;
      resolve(decision: true | string): void;
    }
  | PendingElicitation;

interface PendingMcpCall {
  readonly rpcId: JsonValue | undefined;
  readonly deferred: PromiseWithResolvers<JsonRecord | undefined>;
  readonly timer?: ReturnType<typeof setTimeout> | undefined;
}

interface WakeupHooks {
  beforeUserTurn(): void;
  /** A person's turn began: what `agy` said on its own while no turn was open is drawn first, inside it. */
  onUserTurnBegun(): void;
  /** A person's turn ended and Desktop was told so: what Desktop should know of how `agy`'s own work shows is told. */
  onUserTurnEnded(): void;
  /** True while an unsolicited `agy` wakeup turn is actively running between user turns. */
  isSelfTurnActive(): boolean;
  /** Ends the running Desktop turn immediately if a reply step already arrived and background work now holds it. */
  onTurnReadyToEnd(): void;
  /** Desktop says whether it holds a person's message: one that waits ends a self-turn, or the turn at its reply. */
  onHostMessageWaiting(isWaiting: boolean): void;
  /** Desktop wrote a message line: a person's typed one is the message Desktop held, if it held one, now given. */
  onHostMessage(line: JsonRecord): void;
  /** Reads what `agy` has written of the turn so far, so a compaction it made is drawn before the turn's end. */
  beforeTurnEnd(): Promise<void>;
  afterUserTurn(): Promise<void>;
  /** Reads what `agy` has written of the transcript now; resolves once it has. */
  reconcileNow(): Promise<void>;
  onInterrupt(): void;
}

/** The wakeup coordinator in full: the session's hooks, and what the live session and its updates give it. */
interface WakeupCoordinator extends WakeupHooks {
  attachLive(live: LiveSession): void;
  detachLive?(): void;
  onTurnAcpUpdate(update: JsonRecord): void;
  /**
   * Whether a line ACP sends in a person's turn, before the turn drew text of its own, is ACP's late copy of a reply
   * the transcript already drew: such a copy is not drawn again.
   */
  isLateRepeat(update: JsonRecord): boolean;
  onUnsolicitedAcpUpdate(update: JsonRecord): void;
  /** The session is about to close: what `agy` said on its own that no step confirmed is shown before it does. */
  beforeClose?(): void;
  close(): void;
}

export type { PendingMcpCall, PendingPermission, RelayedListing, WakeupCoordinator, WakeupHooks };
