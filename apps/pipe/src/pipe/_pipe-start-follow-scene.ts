import { ASKER, CHILD, NEON, NEON_LAUNCH, NOW_MS, OPUS } from "./_pipe-start-scene.ts";
import { isPlainRecord } from "./pipe-child-seats.policy.ts";
import type { StartFollow } from "./pipe-start-follow.service.ts";
import { createStartFollow } from "./pipe-start-follow.service.ts";
import { CLAIM_TTL_MS, recordNameOf, STARTED_TTL_MS, type StartClaim } from "./pipe-start-intent.policy.ts";
import type { JsonObject } from "./pipe-start-model.policy.ts";
import { createMemoryStartRecords } from "./pipe-start-records.memory.ts";
import type { StartRecordStore } from "./pipe-start-records.port.ts";

/*
 * What the start-follow tests share (docs/architecture.md section 2.1): an asking session's follow over in-memory start
 * records, with Claude Desktop, the edge, a fake that records each call made on it and answers as it is told to.
 */

const WAIT_MS = 1000;

interface DesktopCall {
  readonly serverName: string;
  readonly tool: string;
  readonly args: unknown;
}

interface CallWaiter {
  readonly count: number;
  resolve(): void;
}

interface FollowScene {
  readonly store: StartRecordStore;
  readonly follow: StartFollow;
  readonly calls: DesktopCall[];
  readonly errors: string[];
  /** Resolves when Desktop has been called `count` times. */
  called(count: number): Promise<void>;
  /** Lets Desktop answer the calls it was holding; only a scene made with `isHolding` holds any. */
  release(): void;
}

interface FollowSceneOptions {
  /** What Desktop answers a call of `tool`; no answer at all when it gives none. */
  answer?(tool: string): JsonObject | undefined;
  /** Whether the follow's pauses end at once, which a wait for a claim that never comes needs. */
  readonly isSleepless?: boolean;
  readonly claimWaitMs?: number;
  readonly hasNoStore?: boolean;
  /** The records the follow keeps, in place of the scene's own in-memory ones. */
  readonly store?: StartRecordStore;
  /** Whether Desktop holds each answer until the scene releases it. */
  readonly isHolding?: boolean;
}

function claimWith(more: Partial<StartClaim> = {}): StartClaim {
  return {
    asker: ASKER,
    child: CHILD,
    runsOn: NEON,
    runsAt: "high",
    setModel: NEON_LAUNCH,
    setEffort: undefined,
    insteadOf: OPUS,
    canApply: true,
    askedModel: NEON,
    askedEffort: undefined,
    expiresAtMs: NOW_MS + CLAIM_TTL_MS,
    ...more,
  };
}

/** Leaves a claim in `store` as a new session's launcher does, answering the record's name. */
function leaveClaim(store: StartRecordStore, more: Partial<StartClaim> = {}): string {
  const claim = claimWith(more);
  const name = recordNameOf("claim", claim.asker, claim.child);
  store.write(name, JSON.stringify(claim));
  return name;
}

function toolCallOf(message: JsonObject): { readonly tool: string; readonly args: unknown } {
  const { params } = message;
  if (!isPlainRecord(params)) {
    throw new Error("a tools/call message holds params");
  }
  return { tool: String(params.name), args: params.arguments };
}

/** Desktop's answer to a tool call that says `text`, as a failure when `isError`. */
function replyText(text: string, isError: boolean): JsonObject {
  return { jsonrpc: "2.0", id: "x", result: { isError, content: [{ type: "text", text }] } };
}

function createFollowScene(options: FollowSceneOptions = {}): FollowScene {
  const store = createMemoryStartRecords();
  const calls: DesktopCall[] = [];
  const errors: string[] = [];
  const waiters: CallWaiter[] = [];
  const answerOf = (tool: string): JsonObject | undefined => {
    if (options.answer === undefined) {
      return replyText("done", false);
    }
    return options.answer(tool);
  };
  const held = Promise.withResolvers<void>();
  let followed: StartRecordStore | undefined = options.store ?? store;
  if (options.hasNoStore === true) {
    followed = undefined;
  }
  const follow = createStartFollow({
    hostSession: ASKER,
    store: followed,
    forward: (serverName: string, message: JsonObject): Promise<JsonObject | undefined> => {
      const call = toolCallOf(message);
      calls.push({ serverName, ...call });
      for (const waiter of waiters) {
        if (calls.length >= waiter.count) {
          waiter.resolve();
        }
      }
      if (options.isHolding === true) {
        return held.promise.then(() => answerOf(call.tool));
      }
      return Promise.resolve(answerOf(call.tool));
    },
    onError: (line: string): void => {
      errors.push(line);
    },
    sleep: (): Promise<void> => {
      if (options.isSleepless === true) {
        return Promise.resolve();
      }
      return Promise.withResolvers<void>().promise;
    },
    claimWaitMs: options.claimWaitMs ?? WAIT_MS,
  });
  return {
    store,
    follow,
    calls,
    errors,
    release: held.resolve,
    called: (count: number): Promise<void> => {
      if (calls.length >= count) {
        return Promise.resolve();
      }
      const reached = Promise.withResolvers<void>();
      waiters.push({ count, resolve: reached.resolve });
      return reached.promise;
    },
  };
}

/** Leaves the mark that `child`'s first launch is over, as its launcher does after its claim. */
function leaveStartedMark(store: StartRecordStore, child: string = CHILD): string {
  const name = recordNameOf("started", child, "first");
  store.write(name, JSON.stringify({ child, expiresAtMs: NOW_MS + STARTED_TTL_MS }));
  return name;
}

export type { DesktopCall, FollowScene };
export { claimWith, createFollowScene, leaveClaim, leaveStartedMark, replyText };
