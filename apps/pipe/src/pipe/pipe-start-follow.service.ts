import { describeError } from "./pipe-relay-framing.policy.ts";
import { answerOfReply } from "./pipe-start-call.policy.ts";
import { claimOf, isClaimFor, type StartClaim } from "./pipe-start-intent.policy.ts";
import { type JsonObject, pickerFormOf } from "./pipe-start-model.policy.ts";
import type { StartRecordStore } from "./pipe-start-records.port.ts";

/*
 * What the launcher of a session that started another does once that session's launcher says what it started on
 * (32-pipe-seats.md section 2.1, `pipe-start-intent.policy.ts`): it has Claude Desktop record the model and effort,
 * since Desktop still holds the ones it chose and would start the session on them again after a restart. The
 * session's program is on that model already, so Desktop's `set_model` to it changes no program and stops no turn.
 * A session that starts later, from a proposal card or after Desktop held its start, leaves its claim when no call
 * waits for it: the claims are watched for as long as this launcher runs.
 */

const MANAGEMENT_SERVER = "ccd_session_mgmt";
/** How long Desktop's answer is held for the new session's launcher to say what it started on. */
const CLAIM_WAIT_MS = 15_000;
/** How often the records are looked at again while a claim is waited for, where a change in them is not seen. */
const CLAIM_LOOK_MS = 250;

/** What became of a started session: what its launcher started it on, and why Desktop did not record it, if so. */
interface StartOutcome {
  readonly claim: StartClaim;
  readonly unrecorded: string | undefined;
}

interface StartFollow {
  /** What `child` started on, waiting a short while for its launcher to say; nothing when it did not in time. */
  outcomeOf(child: string): Promise<StartOutcome | undefined>;
  /** Follows the sessions that start later, when no call waits for them, for as long as the launcher runs. */
  watchLater(): void;
  stop(): void;
}

interface StartFollowOptions {
  /** The Desktop session this launcher runs. */
  readonly hostSession: string;
  readonly store: StartRecordStore | undefined;
  /** Calls one of Desktop's own tools for the launcher itself. */
  forward(serverName: string, message: JsonObject): Promise<JsonObject | undefined>;
  onError?(line: string): void;
  sleep?(milliseconds: number): Promise<void>;
  readonly claimWaitMs?: number;
}

interface FollowState {
  readonly options: StartFollowOptions;
  /** Each session whose claim was read, with what became of recording it. */
  readonly settled: Map<string, Promise<StartOutcome>>;
  changed: PromiseWithResolvers<void>;
  unwatch: (() => void) | undefined;
  isStopped: boolean;
}

/** Has Desktop record what `claim`'s session started on, answering why it could not when it could not. */
async function recordOnDesktop(state: FollowState, claim: StartClaim): Promise<StartOutcome> {
  let model: string | undefined;
  if (claim.setModel !== undefined) {
    model = pickerFormOf(claim.setModel);
  }
  const settings: (readonly [string, string, string | undefined])[] = [
    ["set_session_model", "model", model],
    ["set_session_effort", "effort", claim.setEffort],
  ];
  const failures = await Promise.all(
    settings.map(async ([tool, key, value]): Promise<string | undefined> => {
      if (value === undefined || value === "") {
        return undefined;
      }
      const answer = answerOfReply(
        await state.options.forward(MANAGEMENT_SERVER, {
          jsonrpc: "2.0",
          id: `seatd-start-${tool}`,
          method: "tools/call",
          params: {
            name: tool,
            arguments: Object.fromEntries([
              ["session_id", claim.child],
              [key, value],
            ]),
          },
        }),
      );
      if (!answer.isError) {
        return undefined;
      }
      return answer.text || `Desktop did not answer ${tool}`;
    }),
  );
  return { claim, unrecorded: failures.find((failure) => failure !== undefined) };
}

/** Reads every claim left for this session, each once, and starts recording it with Desktop. */
function readClaims(state: FollowState): void {
  const { store, hostSession } = state.options;
  const names = (store?.names() ?? []).filter((name) => isClaimFor(name, hostSession));
  for (const name of names) {
    const claim = claimOf(store?.read(name) ?? "");
    if (claim !== undefined && store?.remove(name) === true && !state.settled.has(claim.child)) {
      const recording = recordOnDesktop(state, claim).catch((error: unknown): StartOutcome => {
        state.options.onError?.(
          `seatd-pipe: session ${claim.child}'s model was not recorded: ${describeError(error)}`,
        );
        return { claim, unrecorded: describeError(error) };
      });
      state.settled.set(claim.child, recording);
    }
  }
}

function watchRecords(state: FollowState): void {
  state.unwatch ??= state.options.store?.watch((): void => {
    const { changed } = state;
    state.changed = Promise.withResolvers<void>();
    changed.resolve();
    if (!state.isStopped) {
      readClaims(state);
    }
  });
}

async function outcomeBy(
  state: FollowState,
  child: string,
  leftMs: number,
): Promise<StartOutcome | undefined> {
  readClaims(state);
  const settled = state.settled.get(child);
  if (settled !== undefined || leftMs <= 0 || state.isStopped) {
    return await settled;
  }
  const pause = Math.min(leftMs, CLAIM_LOOK_MS);
  const sleep = state.options.sleep ?? ((milliseconds: number): Promise<void> => Bun.sleep(milliseconds));
  await Promise.race([state.changed.promise, sleep(pause)]);
  return await outcomeBy(state, child, leftMs - pause);
}

function createStartFollow(options: StartFollowOptions): StartFollow {
  const state: FollowState = {
    options,
    settled: new Map(),
    changed: Promise.withResolvers<void>(),
    unwatch: undefined,
    isStopped: false,
  };
  return {
    outcomeOf: async (child: string): Promise<StartOutcome | undefined> => {
      if (options.store === undefined) {
        return undefined;
      }
      const isWatching = state.unwatch !== undefined;
      watchRecords(state);
      try {
        return await outcomeBy(state, child, options.claimWaitMs ?? CLAIM_WAIT_MS);
      } finally {
        if (!isWatching) {
          state.unwatch?.();
          state.unwatch = undefined;
        }
      }
    },
    watchLater: (): void => {
      watchRecords(state);
      readClaims(state);
    },
    stop: (): void => {
      state.isStopped = true;
      state.unwatch?.();
      state.unwatch = undefined;
      state.changed.resolve();
    },
  };
}

export type { StartFollow, StartOutcome };
export { CLAIM_LOOK_MS, createStartFollow };
