import type {
  PipeJournalEffect,
  PipeJournalInput,
  PipeJournalState,
  PipeJournalTransition,
} from "./pipe-journal.types.ts";

const INITIAL_JOURNAL_STATE: PipeJournalState = {
  kind: "active",
  openDescriptors: 0,
  consecutiveAppendFailures: 0,
  hasGap: false,
};

function rejected(state: PipeJournalState, event: PipeJournalInput): PipeJournalTransition {
  return { state, effects: [{ kind: "rejected", event: event.kind, state: state.kind }] };
}

function canAdmitPipeInput(state: PipeJournalState): boolean {
  return state.kind === "active" || state.kind === "degraded";
}

function isSealedJournalState(state: PipeJournalState): boolean {
  return state.kind === "sealed";
}

function transitionActive(
  state: Extract<PipeJournalState, { readonly kind: "active" }>,
  event: PipeJournalInput,
): PipeJournalTransition {
  switch (event.kind) {
    case "descriptorOpened":
      return { state: { ...state, openDescriptors: state.openDescriptors + 1 }, effects: [] };
    case "descriptorSettled":
      if (state.openDescriptors === 0) {
        return rejected(state, event);
      }
      return { state: { ...state, openDescriptors: state.openDescriptors - 1 }, effects: [] };
    case "frameCommitted":
      return {
        state: { ...state, consecutiveAppendFailures: 0, hasGap: state.hasGap || event.isGap },
        effects: [],
      };
    case "appendFailed":
      if (event.isPersistent) {
        return {
          state: {
            kind: "unhealthy",
            openDescriptors: state.openDescriptors,
            reason: event.reason,
            hasGap: true,
          },
          effects: [
            { kind: "stopInputAdmission", reason: event.reason },
            { kind: "markPipeUnhealthy", reason: event.reason },
          ],
        };
      }
      return {
        state: {
          kind: "degraded",
          openDescriptors: state.openDescriptors,
          consecutiveAppendFailures: 1,
          lastFailure: event.reason,
          hasGap: true,
        },
        effects: [{ kind: "recordGap", reason: "append-failed", detail: event.reason }],
      };
    case "beginSeal":
      return beginSealFrom(state, event.exitCode, false);
    case "closedCommitted":
      return rejected(state, event);
    default: {
      const unreachable: never = event;
      throw new Error(`unreachable journal input ${JSON.stringify(unreachable)}`);
    }
  }
}

function transitionDegraded(
  state: Extract<PipeJournalState, { readonly kind: "degraded" }>,
  event: PipeJournalInput,
): PipeJournalTransition {
  switch (event.kind) {
    case "descriptorOpened":
      return { state: { ...state, openDescriptors: state.openDescriptors + 1 }, effects: [] };
    case "descriptorSettled":
      if (state.openDescriptors === 0) {
        return rejected(state, event);
      }
      return { state: { ...state, openDescriptors: state.openDescriptors - 1 }, effects: [] };
    case "frameCommitted":
      return {
        state: {
          kind: "active",
          openDescriptors: state.openDescriptors,
          consecutiveAppendFailures: 0,
          hasGap: state.hasGap || event.isGap,
        },
        effects: [],
      };
    case "appendFailed":
      if (!event.isPersistent) {
        return {
          state: {
            ...state,
            consecutiveAppendFailures: state.consecutiveAppendFailures + 1,
            lastFailure: event.reason,
          },
          effects: [],
        };
      }
      return {
        state: {
          kind: "unhealthy",
          openDescriptors: state.openDescriptors,
          reason: event.reason,
          hasGap: true,
        },
        effects: [
          { kind: "stopInputAdmission", reason: event.reason },
          { kind: "markPipeUnhealthy", reason: event.reason },
        ],
      };
    case "beginSeal":
      return beginSealFrom(state, event.exitCode, false);
    case "closedCommitted":
      return rejected(state, event);
    default: {
      const unreachable: never = event;
      throw new Error(`unreachable journal input ${JSON.stringify(unreachable)}`);
    }
  }
}

function transitionUnhealthy(
  state: Extract<PipeJournalState, { readonly kind: "unhealthy" }>,
  event: PipeJournalInput,
): PipeJournalTransition {
  switch (event.kind) {
    case "descriptorOpened":
      return { state: { ...state, openDescriptors: state.openDescriptors + 1 }, effects: [] };
    case "descriptorSettled":
      if (state.openDescriptors === 0) {
        return rejected(state, event);
      }
      return { state: { ...state, openDescriptors: state.openDescriptors - 1 }, effects: [] };
    case "frameCommitted":
      return { state: { ...state, hasGap: state.hasGap || event.isGap }, effects: [] };
    case "appendFailed":
      return { state: { ...state, reason: event.reason, hasGap: true }, effects: [] };
    case "beginSeal":
      return beginSealFrom(state, event.exitCode, true);
    case "closedCommitted":
      return rejected(state, event);
    default: {
      const unreachable: never = event;
      throw new Error(`unreachable journal input ${JSON.stringify(unreachable)}`);
    }
  }
}

function beginSealFrom(
  state: { readonly openDescriptors: number; readonly hasGap: boolean },
  exitCode: number,
  isUnhealthy: boolean,
): PipeJournalTransition {
  const effects: PipeJournalEffect[] = [];
  if (!isUnhealthy) {
    effects.push({ kind: "stopInputAdmission", reason: "journal sealing" });
  }
  if (state.openDescriptors === 0) {
    effects.push({ kind: "commitClosed", exitCode, isSealed: !isUnhealthy });
  }
  return {
    state: {
      kind: "sealing",
      openDescriptors: state.openDescriptors,
      isUnhealthy,
      hasGap: state.hasGap,
      exitCode,
    },
    effects,
  };
}

function transitionSealing(
  state: Extract<PipeJournalState, { readonly kind: "sealing" }>,
  event: PipeJournalInput,
): PipeJournalTransition {
  switch (event.kind) {
    case "descriptorSettled": {
      if (state.openDescriptors === 0) {
        return rejected(state, event);
      }
      const nextDescriptors = state.openDescriptors - 1;
      const nextState: PipeJournalState = { ...state, openDescriptors: nextDescriptors };
      if (nextDescriptors === 0) {
        return {
          state: nextState,
          effects: [{ kind: "commitClosed", exitCode: state.exitCode, isSealed: !state.isUnhealthy }],
        };
      }
      return { state: nextState, effects: [] };
    }
    case "frameCommitted":
      return { state: { ...state, hasGap: state.hasGap || event.isGap }, effects: [] };
    case "appendFailed":
      return {
        state: { ...state, isUnhealthy: true, hasGap: true },
        effects: [{ kind: "markPipeUnhealthy", reason: event.reason }],
      };
    case "closedCommitted": {
      const canSeal = state.openDescriptors === 0 && !state.isUnhealthy && event.isSealed;
      if (canSeal) {
        return {
          state: {
            kind: "sealed",
            exitCode: event.exitCode,
            hasGap: state.hasGap,
            closedSeq: event.seq,
          },
          effects: [],
        };
      }
      let reason = "closed unsealed";
      if (state.isUnhealthy) {
        reason = "closed after capture became unhealthy";
      } else if (state.openDescriptors > 0) {
        reason = "closed with unsettled descriptors";
      }
      return {
        state: {
          kind: "closedUnsealed",
          exitCode: event.exitCode,
          reason,
          hasGap: true,
          closedSeq: event.seq,
        },
        effects: [],
      };
    }
    case "descriptorOpened":
    case "beginSeal":
      return rejected(state, event);
    default: {
      const unreachable: never = event;
      throw new Error(`unreachable journal input ${JSON.stringify(unreachable)}`);
    }
  }
}

/** Pure transition table for capture health, input admission, descriptor settling, and sealing. */
function transitionPipeJournal(state: PipeJournalState, event: PipeJournalInput): PipeJournalTransition {
  switch (state.kind) {
    case "active":
      return transitionActive(state, event);
    case "degraded":
      return transitionDegraded(state, event);
    case "unhealthy":
      return transitionUnhealthy(state, event);
    case "sealing":
      return transitionSealing(state, event);
    case "sealed":
    case "closedUnsealed":
      return rejected(state, event);
    default: {
      const unreachable: never = state;
      throw new Error(`unreachable journal state ${JSON.stringify(unreachable)}`);
    }
  }
}

export { canAdmitPipeInput, INITIAL_JOURNAL_STATE, isSealedJournalState, transitionPipeJournal };
