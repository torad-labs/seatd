import { describeError } from "./pipe-relay-framing.policy.ts";
import { answerOfReply } from "./pipe-start-call.policy.ts";
import { claimOf, isRecordOf, recordNameOf, type StartClaim } from "./pipe-start-intent.policy.ts";
import {
  isSameModel,
  type JsonObject,
  parsedObject,
  pickerFormOf,
  trimmed,
} from "./pipe-start-model.policy.ts";
import type { Asked } from "./pipe-start-note.policy.ts";
import type { StartRecordStore } from "./pipe-start-records.port.ts";

/*
 * What the launcher of a session that started another does once that session's launcher says what it started on
 * (docs/architecture.md section 2.1, `pipe-start-intent.policy.ts`): it has Claude Desktop record the model and effort,
 * since Desktop still holds the ones it chose and would start the session on them again after a restart. The
 * session's program is on that model already, so Desktop's `set_model` to it changes no program and stops no turn.
 * The claim is removed once Desktop has answered: until then the session's own launcher keeps it on the model it
 * started on. A session that starts later, from a proposal card or after Desktop held its start, leaves its claim
 * when no call waits for it: the claims are watched for as long as this launcher runs.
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
  /**
   * What `child` started on, waiting a short while for its launcher to say and for Desktop to record it; nothing
   * when its launcher did not say in time.
   */
  outcomeOf(child: string): Promise<StartOutcome | undefined>;
  /** Whether `child`'s first launch is over, by the mark its launcher left. */
  hasStarted(child: string): boolean;
  /** What `child`'s launcher says it started on, by that mark; nothing when it left none, or said nothing. */
  ranOn(child: string): Asked;
  /** Follows the sessions that start later, when no call waits for them, for as long as the launcher runs. */
  watchLater(): void;
  stop(): void;
}

type DesktopForward = (serverName: string, message: JsonObject) => Promise<JsonObject | undefined>;

interface StartFollowOptions {
  /** The Desktop session this launcher runs. */
  readonly hostSession: string;
  readonly store: StartRecordStore | undefined;
  /** Calls one of Desktop's own tools for the launcher itself. */
  readonly forward: DesktopForward;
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

/** Runs `step` on the records, answering `otherwise` and saying so when they cannot be used. */
function onStore<Answer>(
  state: FollowState,
  otherwise: Answer,
  step: (store: StartRecordStore) => Answer,
): Answer {
  const { store } = state.options;
  if (store === undefined) {
    return otherwise;
  }
  try {
    return step(store);
  } catch (error: unknown) {
    state.options.onError?.(`seatd-pipe: the start records could not be used: ${describeError(error)}`);
    return otherwise;
  }
}

/** Has Desktop set `child`'s model or effort, answering why it did not when it did not. */
async function setOnDesktop(
  forward: DesktopForward,
  child: string,
  setting: { readonly model: string } | { readonly effort: string },
): Promise<string | undefined> {
  let tool = "set_session_effort";
  if ("model" in setting) {
    tool = "set_session_model";
  }
  const answer = answerOfReply(
    await forward(MANAGEMENT_SERVER, {
      jsonrpc: "2.0",
      id: `seatd-start-${tool}`,
      method: "tools/call",
      params: {
        name: tool,
        arguments: Object.fromEntries([["session_id", child], ...Object.entries(setting)]),
      },
    }),
  );
  if (!answer.isError) {
    return undefined;
  }
  return answer.text || `Desktop did not answer ${tool}`;
}

/** Has Desktop record what `claim`'s session started on, answering why it could not when it could not. */
async function recordOnDesktop(state: FollowState, claim: StartClaim): Promise<StartOutcome> {
  const settings: Parameters<typeof setOnDesktop>[2][] = [];
  // Where the launcher put only a context window on the model Desktop launched, Desktop already records that
  // model, and asking it to record it again has Desktop send the session its own form of it, which takes the
  // window asked for off again. So Desktop is asked only where the model itself is another one.
  if (claim.setModel !== undefined && !isSameModel(claim.setModel, claim.insteadOf)) {
    settings.push({ model: pickerFormOf(claim.setModel) });
  }
  if (claim.setEffort !== undefined) {
    settings.push({ effort: claim.setEffort });
  }
  const failures = await Promise.all(
    settings.map((setting) => setOnDesktop(state.options.forward, claim.child, setting)),
  );
  return { claim, unrecorded: failures.find((failure) => failure !== undefined) };
}

/**
 * Records one claim with Desktop, and removes the record `name` it was read from once Desktop has answered,
 * whatever it answered; a claim read from a session's own mark has no record to remove.
 */
async function settle(
  state: FollowState,
  name: string | undefined,
  claim: StartClaim,
): Promise<StartOutcome> {
  let outcome: StartOutcome;
  try {
    outcome = await recordOnDesktop(state, claim);
  } catch (error: unknown) {
    state.options.onError?.(
      `seatd-pipe: session ${claim.child}'s model was not recorded: ${describeError(error)}`,
    );
    outcome = { claim, unrecorded: describeError(error) };
  }
  if (name !== undefined) {
    onStore<boolean>(state, false, (store) => store.remove(name));
  }
  return outcome;
}

/** Reads every claim left for this session, each once, and starts recording it with Desktop. */
function readClaims(state: FollowState): void {
  const { hostSession } = state.options;
  const names = onStore<readonly string[]>(state, [], (store) =>
    store.names().filter((name) => isRecordOf(name, "claim", hostSession)),
  );
  for (const name of names) {
    const claim = claimOf(onStore<string | undefined>(state, undefined, (store) => store.read(name)) ?? "");
    if (claim !== undefined && claim.asker === hostSession && !state.settled.has(claim.child)) {
      state.settled.set(claim.child, settle(state, name, claim));
    }
  }
}

function watchRecords(state: FollowState): void {
  state.unwatch ??= onStore<(() => void) | undefined>(state, undefined, (store) =>
    store.watch((): void => {
      const { changed } = state;
      state.changed = Promise.withResolvers<void>();
      changed.resolve();
      if (!state.isStopped) {
        readClaims(state);
      }
    }),
  );
}

/** The mark `child`'s launcher leaves after its claim, when its first launch is over. */
function markOf(state: FollowState, child: string): string | undefined {
  const mark = recordNameOf("started", child, "first");
  return onStore<string | undefined>(state, undefined, (store) => store.read(mark));
}

/** Whether `child`'s first launch is over, by the mark its launcher leaves after its claim. */
function hasStarted(state: FollowState, child: string): boolean {
  return markOf(state, child) !== undefined;
}

/**
 * Reads what `child` started on from its own mark, where its launcher took what this session asked and could not
 * leave the claim that says so: the mark says it again, so the session is never reported as left on Desktop's
 * choice when it was not.
 */
function readMark(state: FollowState, child: string, mark: string | undefined): void {
  const claim = claimOf(mark ?? "");
  if (claim?.asker === state.options.hostSession && claim.child === child && !state.settled.has(child)) {
    state.settled.set(child, settle(state, undefined, claim));
  }
}

async function outcomeBy(
  state: FollowState,
  child: string,
  leftMs: number,
): Promise<StartOutcome | undefined> {
  // Looked at before the claims: a launcher leaves its mark after its claim, so a mark with no claim is final.
  const mark = markOf(state, child);
  const isOver = mark !== undefined;
  readClaims(state);
  readMark(state, child, mark);
  const settled = state.settled.get(child);
  if (settled !== undefined || isOver || leftMs <= 0 || state.isStopped) {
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
      watchRecords(state);
      return await outcomeBy(state, child, options.claimWaitMs ?? CLAIM_WAIT_MS);
    },
    hasStarted: (child: string): boolean => hasStarted(state, child),
    ranOn: (child: string): Asked => {
      const mark = parsedObject(markOf(state, child) ?? "");
      return { model: trimmed(mark, "runsOn"), effort: trimmed(mark, "runsAt") };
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

export type { DesktopForward, StartFollow, StartOutcome };
export { CLAIM_LOOK_MS, createStartFollow, setOnDesktop };
