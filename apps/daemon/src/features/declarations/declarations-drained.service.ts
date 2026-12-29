import type { SeatName } from "#kernel/seat-name.ts";
import { startFailureReason } from "./declarations-failure.service.ts";
import { storedOrDeclaredSession } from "./declarations-launch.service.ts";
import { resume } from "./declarations-resume.service.ts";
import { start } from "./declarations-start.service.ts";
import type { DeclarationsState } from "./declarations-state.service.ts";
import type { DrainedStep } from "./declarations-verbs.types.ts";
import type { SeatStartRequest } from "./seat-control.port.ts";

/**
 * Why a seat with a conversation is left stopped when its resume was not asked for (`SEATD_RESUME_AFTER_DRAIN`
 * off): resuming continues the conversation with nobody asked, and the daemon can't read what that costs. A harness
 * that is woken when it starts and has no session to resume holds a conversation too: a fresh one, begun by the wake.
 */
const CONVERSATION_UNASKED = "its conversation is not resumed unasked";

/** What a drain-resume call is given: its restoration identity, and whether conversations resume too. */
interface DrainResumeOptions {
  readonly recoveryAttempt: string;
  /** False leaves every seat whose harness resumes a session or is woken stopped, and still restarts the programs. */
  readonly canResumeConversations: boolean;
}

/** Adds automatic restoration identity only to launches made by this drain-resume call. */
function recoveryState(state: DeclarationsState, recoveryAttempt: string): DeclarationsState {
  return {
    ...state,
    seats: {
      ...state.seats,
      start: (request: SeatStartRequest): ReturnType<DeclarationsState["seats"]["start"]> =>
        state.seats.start({ ...request, recoveryAttempt }),
    },
  };
}

function skipped(seat: SeatName, reason: string): DrainedStep {
  return { kind: "skipped", unresumed: { seat, reason } };
}

function failed(seat: SeatName, reason: string): DrainedStep {
  return { kind: "failed", unresumed: { seat, reason } };
}

/**
 * Resumes one seat a graceful drain stopped, as the resume verb would with no session named, once the row
 * shows it has a session of its own to go back to. A seat with none is left stopped: resuming it would
 * continue the newest conversation in its folder, which in a shared checkout can be another seat's, and a
 * fresh start is what recover is for. A harness with no session-resume support restarts from its stored command,
 * arguments, working directory and environment. With `canResumeConversations` false every seat that holds a
 * conversation is left stopped and says why: one whose harness resumes a session, and one whose harness is woken
 * when it starts, which begins a new conversation. What still restarts then is what is never woken: a program or a
 * shell.
 * Undeclared and already running seats are skipped. A damaged row or a launch that fails is a failure of that
 * seat only.
 */
async function resumeDrainedSeat(
  state: DeclarationsState,
  seat: SeatName,
  canResumeConversations: boolean,
): Promise<DrainedStep> {
  const read = state.repository.get(seat);
  if (read === undefined) {
    return skipped(seat, "not declared");
  }
  if (!read.ok) {
    return failed(seat, `declaration is corrupt: ${read.error.reason}`);
  }
  if (state.seats.isAlive(seat)) {
    return skipped(seat, "already running");
  }
  const declaration = read.value;
  const harness = state.harnesses.harnessOf(declaration.provider);
  const holdsConversation = harness?.sessions.resume !== undefined || harness?.wakeText !== undefined;
  if (holdsConversation && !canResumeConversations) {
    return skipped(seat, CONVERSATION_UNASKED);
  }
  if (harness?.sessions.resume === undefined) {
    const restarted = await start(state, { seat });
    if (!restarted.ok) {
      return failed(seat, startFailureReason(restarted.error));
    }
    return {
      kind: "resumed",
      resumed: { seat, pid: restarted.value.pid, isWakeSent: restarted.value.isWakeSent },
    };
  }
  const ownSession = storedOrDeclaredSession(declaration, harness);
  if (!ownSession.ok) {
    return failed(seat, startFailureReason(ownSession.error));
  }
  if (ownSession.value === undefined) {
    return skipped(seat, "no session of its own is recorded");
  }
  const resumed = await resume(state, { seat, sessionId: undefined });
  if (!resumed.ok) {
    return failed(seat, startFailureReason(resumed.error));
  }
  return {
    kind: "resumed",
    resumed: { seat, pid: resumed.value.pid, isWakeSent: resumed.value.isWakeSent },
  };
}

/** Resumes one seat a graceful drain stopped, and answers a throw as a failure of that seat only. */
function resumeAfterDrain(
  state: DeclarationsState,
  seat: SeatName,
  options: DrainResumeOptions,
): Promise<DrainedStep> {
  const recovering = recoveryState(state, options.recoveryAttempt);
  return resumeDrainedSeat(recovering, seat, options.canResumeConversations).catch(
    (resumeError: unknown): DrainedStep => failed(seat, `the resume threw: ${String(resumeError)}`),
  );
}

export type { DrainResumeOptions };
export { CONVERSATION_UNASKED, resumeAfterDrain };
