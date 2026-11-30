import type { JsonRecord, SdkMessageForwarder } from "./acp.types.ts";
import { describeError } from "./acp-error.policy.ts";
import { callSessionMgmt } from "./acp-session-mgmt.service.ts";
import { startedSessionIdOf } from "./acp-start-session-model.policy.ts";
import { enforceOnStartedChild, enforceStartSessionModel } from "./acp-start-session-model.service.ts";
import {
  dismissedTaskIdOf,
  isSessionOf,
  type LinkedSession,
  linkedSessionsOf,
  proposalOf,
  proposedTaskIdOf,
  type StartSessionProposal,
  startedProposalIdOf,
} from "./acp-start-session-proposal.policy.ts";

/*
 * The `start_session` model enforcer of one bridge, for every way a session starts: a direct start is enforced on its
 * reply (`acp-start-session-model.service.ts`); a proposal (`initiation: "own_initiative"`) asking for a model or
 * effort is kept until its card is dismissed or its session starts. When the model starts the card by its
 * `proposal_id`, the reply names the session and the proposal's brief is enforced on it. When the user clicks Start,
 * Desktop tells the parent only on its next turn, which may be minutes away; but it lists the new session among the
 * parent's linked ones at once. So while any proposal is kept, the enforcer reads that list every 1.5 seconds and
 * enforces a proposal on the first linked session it has not seen before that carries the proposal's name, or its
 * title when it gave no name. Sessions linked before the proposal was made, and every session it has enforced, are
 * known and never touched again. Each proposal is enforced once, whichever path finds its session first.
 */

const POLL_MS = 1500;
const DEFAULT_PROPOSAL_TTL_MS = 300_000;

interface KeptProposal {
  readonly proposal: StartSessionProposal;
  readonly expiresAt: number;
}

/** The clock's repeating timer, the one edge of the watch: starts calling `tick` every `milliseconds`, stopped by its return. */
type Every = (milliseconds: number, tick: () => void) => () => void;

/** A call the parent made on one of Desktop's servers, and Desktop's reply to it. */
interface AnsweredCall {
  readonly serverName: string;
  readonly message: JsonRecord;
  readonly reply: JsonRecord;
}

interface StartSessionEnforcer {
  /** Enforces or keeps what `call` asked for, and returns the reply the parent is to be given. */
  afterCall(call: AnsweredCall): Promise<JsonRecord>;
  /** The bridge is closing: no proposal is kept and no list is read again. */
  close(): void;
}

interface EnforcerState {
  readonly forward: SdkMessageForwarder;
  sleep(milliseconds: number): Promise<void>;
  readonly every: Every;
  now(): number;
  readonly proposalTtlMs: number;
  readonly log: ((line: string) => void) | undefined;
  readonly proposals: Map<string, KeptProposal>;
  readonly known: Set<string>;
  stopWatch: (() => void) | undefined;
  isReading: boolean;
  isClosed: boolean;
}

const everyOfTimers: Every = (milliseconds: number, tick: () => void): (() => void) => {
  const timer = setInterval(tick, milliseconds);
  return (): void => clearInterval(timer);
};

async function readLinked(state: EnforcerState): Promise<LinkedSession[]> {
  return linkedSessionsOf(await callSessionMgmt(state.forward, "list_sessions", { linked: true }));
}

function stopWatchWhenIdle(state: EnforcerState): void {
  if (state.proposals.size > 0 && !state.isClosed) {
    return;
  }
  state.stopWatch?.();
  state.stopWatch = undefined;
}

/** Enforces `proposal` on the session it became, noting what was done on `reply` when a call is answered with it. */
function enforceProposal(
  state: EnforcerState,
  sessionId: string,
  proposal: StartSessionProposal,
  reply: JsonRecord = {},
): Promise<JsonRecord> {
  return enforceOnStartedChild({
    forward: state.forward,
    sleep: state.sleep,
    log: state.log,
    childSessionId: sessionId,
    intent: proposal.intent,
    reply,
  });
}

function pruneExpiredProposals(state: EnforcerState): void {
  const now = state.now();
  for (const [taskId, kept] of state.proposals) {
    if (now >= kept.expiresAt) {
      state.proposals.delete(taskId);
    }
  }
}

function matchesAnyProposal(state: EnforcerState, session: LinkedSession): boolean {
  for (const kept of state.proposals.values()) {
    if (isSessionOf(session, kept.proposal)) {
      return true;
    }
  }
  return false;
}

/** Takes the proposal `session` came from, if it is one this enforcer keeps, so no other path enforces it. */
function takeProposalOf(state: EnforcerState, session: LinkedSession): StartSessionProposal | undefined {
  for (const [taskId, kept] of state.proposals) {
    if (isSessionOf(session, kept.proposal)) {
      state.proposals.delete(taskId);
      return kept.proposal;
    }
  }
  return undefined;
}

async function readOnce(state: EnforcerState): Promise<void> {
  if (state.isReading || state.isClosed) {
    return;
  }
  pruneExpiredProposals(state);
  if (state.proposals.size === 0) {
    stopWatchWhenIdle(state);
    return;
  }
  state.isReading = true;
  try {
    for (const session of await readLinked(state)) {
      if (!(state.known.has(session.sessionId) || state.isClosed)) {
        const proposal = takeProposalOf(state, session);
        state.known.add(session.sessionId);
        if (proposal !== undefined) {
          void enforceProposal(state, session.sessionId, proposal).catch((error: unknown): void => {
            state.log?.(
              `seatd-pipe: failed to enforce start_session proposal for ${session.sessionId}: ${describeError(error)}`,
            );
          });
        }
      }
    }
  } catch (error: unknown) {
    // A list that cannot be read now is read again at the next tick.
    state.log?.(
      `seatd-pipe: could not poll linked sessions for start_session proposal: ${describeError(error)}`,
    );
  } finally {
    state.isReading = false;
    stopWatchWhenIdle(state);
  }
}

async function keepProposal(
  state: EnforcerState,
  taskId: string,
  proposal: StartSessionProposal,
): Promise<void> {
  pruneExpiredProposals(state);
  for (const session of await readLinked(state)) {
    if (!matchesAnyProposal(state, session)) {
      state.known.add(session.sessionId);
    }
  }
  if (state.isClosed) {
    return;
  }
  state.proposals.set(taskId, { proposal, expiresAt: state.now() + state.proposalTtlMs });
  state.stopWatch ??= state.every(POLL_MS, () => {
    void readOnce(state).catch((error: unknown): void => {
      state.log?.(`seatd-pipe: start_session proposal poll failed: ${describeError(error)}`);
    });
  });
}

async function afterProposalStart(
  state: EnforcerState,
  taskId: string,
  reply: JsonRecord,
): Promise<JsonRecord> {
  const sessionId = startedSessionIdOf(reply);
  const kept = state.proposals.get(taskId);
  if (sessionId === undefined || kept === undefined) {
    return reply;
  }
  state.proposals.delete(taskId);
  state.known.add(sessionId);
  stopWatchWhenIdle(state);
  return await enforceProposal(state, sessionId, kept.proposal, reply);
}

async function afterCall(state: EnforcerState, call: AnsweredCall): Promise<JsonRecord> {
  const { serverName, message, reply } = call;
  const dismissed = dismissedTaskIdOf(serverName, message);
  if (dismissed !== undefined) {
    state.proposals.delete(dismissed);
    stopWatchWhenIdle(state);
    return reply;
  }
  const proposal = proposalOf(serverName, message);
  const taskId = proposedTaskIdOf(reply);
  if (proposal !== undefined && taskId !== undefined) {
    await keepProposal(state, taskId, proposal);
    return reply;
  }
  const startedProposal = startedProposalIdOf(serverName, message);
  if (startedProposal !== undefined) {
    return await afterProposalStart(state, startedProposal, reply);
  }
  const sessionId = startedSessionIdOf(reply);
  if (sessionId !== undefined) {
    state.known.add(sessionId);
  }
  return await enforceStartSessionModel({
    serverName,
    message,
    reply,
    forward: state.forward,
    sleep: state.sleep,
    log: state.log,
  });
}

/** Creates one bridge's `start_session` enforcer, over `forward` to Desktop's `ccd_session_mgmt`. */
function createStartSessionEnforcer(options: {
  readonly forward: SdkMessageForwarder;
  sleep?(milliseconds: number): Promise<void>;
  readonly every?: Every | undefined;
  now?(): number;
  readonly proposalTtlMs?: number | undefined;
  readonly log?: ((line: string) => void) | undefined;
}): StartSessionEnforcer {
  const state: EnforcerState = {
    forward: options.forward,
    sleep: options.sleep ?? ((milliseconds: number): Promise<void> => Bun.sleep(milliseconds)),
    every: options.every ?? everyOfTimers,
    now: options.now ?? ((): number => Date.now()),
    proposalTtlMs: options.proposalTtlMs ?? DEFAULT_PROPOSAL_TTL_MS,
    log: options.log,
    proposals: new Map(),
    known: new Set(),
    stopWatch: undefined,
    isReading: false,
    isClosed: false,
  };
  return {
    afterCall: (call: AnsweredCall): Promise<JsonRecord> =>
      afterCall(state, call).catch((error: unknown) => {
        state.log?.(`seatd-pipe: start_session post-call hook failed: ${describeError(error)}`);
        return call.reply;
      }),
    close: (): void => {
      state.isClosed = true;
      state.proposals.clear();
      stopWatchWhenIdle(state);
    },
  };
}

export type { AnsweredCall, Every, StartSessionEnforcer };
export { createStartSessionEnforcer };
