import type { PipeStreamV2Body } from "@seatd/protocol/pipe-stream.types";
import type { PipeJournalInput, PipeJournalState, PipeJournalTransition } from "./pipe-journal.types.ts";

const INITIAL_JOURNAL_STATE: PipeJournalState = {
  kind: "active",
  openDescriptors: 0,
  hasGap: false,
};

function rejected(state: PipeJournalState, event: PipeJournalInput): PipeJournalTransition {
  return { state, effects: [{ kind: "rejected", event: event.kind, state: state.kind }] };
}

function canAdmitPipeInput(state: PipeJournalState): boolean {
  return state.kind === "active" || state.kind === "degraded";
}

/** Whether the journal has its last frame, which nothing follows. */
function isEndedJournal(state: PipeJournalState): boolean {
  return state.kind === "sealed" || state.kind === "closedUnsealed";
}

/** Whether a journal that ends now is whole: every descriptor settled, and nothing of the capture lost. */
function isSealable(state: PipeJournalState): boolean {
  return state.kind === "sealing" && state.openDescriptors === 0 && !state.isUnhealthy;
}

/** Whether `body` may be appended: an end only once sealing has begun, and only one that says how the journal ends. */
function isAllowedInJournal(state: PipeJournalState, body: PipeStreamV2Body): boolean {
  return body.kind !== "closed" || (state.kind === "sealing" && body.isSealed === isSealable(state));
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
      return { state: { ...state, hasGap: state.hasGap || event.isGap }, effects: [] };
    case "appendFailed":
      if (event.isPersistent) {
        return {
          state: { kind: "unhealthy", openDescriptors: state.openDescriptors, hasGap: true },
          effects: [{ kind: "markPipeUnhealthy", reason: event.reason }],
        };
      }
      return {
        state: { kind: "degraded", openDescriptors: state.openDescriptors, hasGap: true },
        effects: [{ kind: "recordGap", reason: "append-failed", detail: event.reason }],
      };
    case "beginSeal":
      return beginSealFrom(state, false);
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
          hasGap: state.hasGap || event.isGap,
        },
        effects: [],
      };
    case "appendFailed":
      if (!event.isPersistent) {
        return { state, effects: [] };
      }
      return {
        state: { kind: "unhealthy", openDescriptors: state.openDescriptors, hasGap: true },
        effects: [{ kind: "markPipeUnhealthy", reason: event.reason }],
      };
    case "beginSeal":
      return beginSealFrom(state, false);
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
      return { state: { ...state, hasGap: true }, effects: [] };
    case "beginSeal":
      return beginSealFrom(state, true);
    case "closedCommitted":
      return rejected(state, event);
    default: {
      const unreachable: never = event;
      throw new Error(`unreachable journal input ${JSON.stringify(unreachable)}`);
    }
  }
}

function beginSealFrom(
  { openDescriptors, hasGap }: { readonly openDescriptors: number; readonly hasGap: boolean },
  isUnhealthy: boolean,
): PipeJournalTransition {
  return { state: { kind: "sealing", openDescriptors, isUnhealthy, hasGap }, effects: [] };
}

function transitionSealing(
  state: Extract<PipeJournalState, { readonly kind: "sealing" }>,
  event: PipeJournalInput,
): PipeJournalTransition {
  switch (event.kind) {
    case "descriptorSettled":
      if (state.openDescriptors === 0) {
        return rejected(state, event);
      }
      return { state: { ...state, openDescriptors: state.openDescriptors - 1 }, effects: [] };
    case "frameCommitted":
      return { state: { ...state, hasGap: state.hasGap || event.isGap }, effects: [] };
    case "appendFailed":
      return {
        state: { ...state, isUnhealthy: true, hasGap: true },
        effects: [{ kind: "markPipeUnhealthy", reason: event.reason }],
      };
    case "closedCommitted":
      if (isSealable(state) && event.isSealed) {
        return { state: { kind: "sealed", hasGap: state.hasGap }, effects: [] };
      }
      return { state: { kind: "closedUnsealed", hasGap: true }, effects: [] };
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

export {
  canAdmitPipeInput,
  INITIAL_JOURNAL_STATE,
  isAllowedInJournal,
  isEndedJournal,
  isSealable,
  transitionPipeJournal,
};
