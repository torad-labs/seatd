import type { SessionInspection } from "@seatd/protocol/verb-session-identity";
import type { SessionBinding } from "#features/sessions/session-binding.repository.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import {
  bindingOf,
  type CandidateFile,
  type InspectedSession,
  isExclusive,
  type SessionQuery,
} from "./session-candidates.adapter.ts";
import { inspectSession } from "./session-inspection.adapter.ts";
import type { RolloutState } from "./transcript-seats.types.ts";

type BindingResult =
  | { readonly ok: true; readonly result: SessionInspection }
  | { readonly ok: false; readonly reason: string };

function clearBinding(state: RolloutState, seat: SeatName, previous: SessionBinding | undefined): void {
  const repository = state.deps.sessionBindings;
  repository?.transaction(() => {
    repository.remove(seat);
    if (previous !== undefined) {
      state.deps.persistBoundSession?.(seat, {
        sessionId: previous.previousSessionId,
        expectedSessionId: previous.sessionId,
        template: previous.template,
      });
    }
  });
}

function storeBinding(
  state: RolloutState,
  seat: SeatName,
  options: {
    readonly inspected: InspectedSession;
    readonly file: CandidateFile;
    readonly previous: SessionBinding | undefined;
  },
): "the live seat has no readable declaration" | "session ownership is unavailable" | undefined {
  const declaration = state.deps.getDeclaration(seat);
  if (declaration === undefined) {
    return "the live seat has no readable declaration";
  }
  const { owner } = options.inspected;
  if (owner === undefined) {
    return "session ownership is unavailable";
  }
  const { file, previous } = options;
  const template = declaration.bindingTemplate ?? JSON.stringify([declaration.provider, declaration.workDir]);
  let previousSessionId = declaration.harnessSessionId;
  if (
    previous !== undefined &&
    previous.template === template &&
    previous.sessionId === declaration.harnessSessionId
  ) {
    ({ previousSessionId } = previous);
  }
  state.deps.sessionBindings?.transaction(() => {
    state.deps.sessionBindings?.put({
      seat,
      owner,
      sessionId: file.sessionId,
      path: file.path,
      device: String(file.device),
      inode: String(file.inode),
      template,
      previousSessionId,
    });
    state.deps.persistBoundSession?.(seat, {
      sessionId: file.sessionId,
      expectedSessionId: declaration.harnessSessionId,
      template,
    });
  });
  return undefined;
}

export function bindInspectedSession(
  state: RolloutState,
  seat: SeatName,
  options: {
    readonly query: SessionQuery | undefined;
    readonly selection: string;
    readonly sessionId?: string | undefined;
  },
): BindingResult {
  const inspected = inspectSession(state, seat, options);
  if (inspected.owner === undefined || inspected.result.selection !== options.selection) {
    return { ok: false, reason: "session selection is stale or incomplete; inspect the live seat again" };
  }
  if (state.deps.sessionBindings === undefined) {
    return { ok: false, reason: "live session bindings are unavailable" };
  }
  // Process changes invalidate live attribution, but declaration guards still protect restoration.
  const previous = state.deps.sessionBindings.get(seat);
  if (options.sessionId === undefined) {
    clearBinding(state, seat, previous);
  } else {
    const matching = inspected.files.filter((candidate) => candidate.sessionId === options.sessionId);
    const [file] = matching;
    if (matching.length !== 1 || file === undefined || !isExclusive(state, { seat, file })) {
      return {
        ok: false,
        reason: "the selected session is absent, ambiguous, shared or incompletely observed",
      };
    }
    const refusal = storeBinding(state, seat, { inspected, file, previous });
    if (refusal !== undefined) {
      return { ok: false, reason: refusal };
    }
  }
  return { ok: true, result: inspectSession(state, seat, options).result };
}

/** Explicit binding lookup; fresh inspect/bind and cached ordinary reads share all identity checks. */
export function boundTranscript(
  state: RolloutState,
  seat: SeatName,
  options: { readonly query: SessionQuery },
):
  | { readonly kind: "absent" }
  | { readonly kind: "bound"; readonly path: string; readonly sessionId: string }
  | { readonly kind: "blocked" } {
  if (state.deps.sessionBindings?.get(seat) === undefined) {
    return { kind: "absent" };
  }
  const inspected = inspectSession(state, seat, { ...options, isFresh: false });
  if (inspected.owner !== undefined) {
    const binding = bindingOf(state, { seat, owner: inspected.owner });
    if (binding === undefined) {
      return { kind: "absent" };
    }
    if (inspected.result.state === "bound") {
      return { kind: "bound", path: binding.path, sessionId: binding.sessionId };
    }
  }
  return { kind: "blocked" };
}
