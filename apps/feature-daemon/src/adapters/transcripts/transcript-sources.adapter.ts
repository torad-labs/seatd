import type { TranscriptLayout } from "#features/harnesses/harness.types.ts";
import type { TranscriptSource } from "#features/messaging/transcript.port.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { recordedTranscriptOf, transcriptAfterRecord } from "./harness-record.adapter.ts";
import { locateRollout, processOf } from "./seat-rollout.adapter.ts";
import { boundTranscript } from "./session-binding.adapter.ts";
import type { SessionQuery } from "./session-candidates.adapter.ts";
import { inspectSession } from "./session-inspection.adapter.ts";
import { resolveOwnedTranscriptLayout } from "./transcript-layout.adapter.ts";
import type {
  ProcessRecordsLayout,
  SeatProcess,
  SessionFilesLayout,
  TranscriptLookup,
} from "./transcript-locator.adapter.ts";
import type { RolloutState, TranscriptAdapterDeps } from "./transcript-seats.types.ts";

/*
 * Resolves a seat's active transcript file and running session id across `processRecords`, `dayFolders`, and
 * `sessionFiles` layouts.
 */

interface SeatLookup {
  readonly layout: TranscriptLayout | undefined;
  readonly lookup: TranscriptLookup;
  isCurrent(): boolean;
}

function unavailableLayout(): boolean {
  return false;
}

function sourceIfCurrent(lookup: SeatLookup, path: string | undefined): TranscriptSource | undefined {
  if (path === undefined || !lookup.isCurrent()) {
    return undefined;
  }
  return { path };
}

function nonBlank(value: string | undefined): string | undefined {
  if (value === undefined || value.trim().length === 0) {
    return undefined;
  }
  return value;
}

function lookupOf(deps: TranscriptAdapterDeps, seat: SeatName): SeatLookup | undefined {
  let declaration: ReturnType<TranscriptAdapterDeps["getDeclaration"]>;
  try {
    declaration = deps.getDeclaration(seat);
  } catch (error) {
    deps.logger?.warn("reading declaration for transcript lookup failed", { seat, error });
    return undefined;
  }
  if (declaration === undefined) {
    return undefined;
  }
  const launchEnv = deps.getLaunchEnv?.(seat) ?? declaration.launchEnv;
  const resolved = resolveOwnedTranscriptLayout(deps.layoutOf(declaration.provider, launchEnv), {
    homeDir: deps.homeDir,
    env: launchEnv,
    observer: deps.processObserver,
    owner: processOf(deps, seat),
  });
  return {
    layout: resolved?.layout,
    isCurrent: resolved?.isCurrent ?? unavailableLayout,
    lookup: {
      homeDir: deps.homeDir,
      workDir: declaration.workDir,
      sessionId: nonBlank(declaration.harnessSessionId),
    },
  };
}

function locateByRecord(
  state: RolloutState,
  seat: SeatName,
  options: {
    readonly layout: ProcessRecordsLayout;
    readonly lookup: TranscriptLookup;
    isCurrent(): boolean;
  },
): string | undefined {
  const { layout, lookup, isCurrent } = options;
  const seatProcess = processOf(state.deps, seat);
  if (seatProcess === undefined) {
    return transcriptAfterRecord(state, seat, lookup) ?? state.locator.findPinnedTranscript(layout, lookup);
  }
  const recorded = recordedTranscriptOf(state, seat, { layout, lookup, process: seatProcess, isCurrent });
  if (recorded !== undefined) {
    return recorded;
  }
  const inspected = inspectSession(state, seat, { query: { layout, lookup }, isFresh: false });
  if (inspected.result.state === "known") {
    return inspected.files.find((candidate) => candidate.sessionId === inspected.result.sessionId)?.path;
  }
  return state.locator.findPinnedTranscript(layout, lookup);
}

function locateSessionFilesTranscript(
  state: RolloutState,
  seat: SeatName,
  options: {
    readonly layout: SessionFilesLayout;
    readonly lookup: TranscriptLookup;
    readonly seatProcess: SeatProcess | undefined;
    isCurrent(): boolean;
  },
): string | undefined {
  const { layout, lookup, seatProcess, isCurrent } = options;
  if (seatProcess !== undefined) {
    const inspected = inspectSession(state, seat, { query: { layout, lookup }, isFresh: false });
    const { sessionId } = inspected.result;
    if (inspected.result.state === "known" && sessionId !== null) {
      if (sessionId !== lookup.sessionId && isCurrent()) {
        try {
          state.deps.recordRunningSession?.(seat, sessionId, seatProcess);
        } catch (error) {
          // Recording failures never block locate.
          state.deps.logger?.warn("recording running session from session files failed", {
            seat,
            sessionId,
            error,
          });
        }
      }
      return inspected.files.find((candidate) => candidate.sessionId === sessionId)?.path;
    }
  }
  return state.locator.findSessionFile(layout, lookup);
}

function runningSessionFilesOf(
  state: RolloutState,
  seat: SeatName,
  options: {
    readonly layout: SessionFilesLayout;
    readonly lookup: TranscriptLookup;
    readonly seatProcess: SeatProcess | undefined;
  },
): { readonly sessionId: string; readonly process: SeatProcess | undefined } | undefined {
  if (options.seatProcess === undefined) {
    return undefined;
  }
  const inspected = inspectSession(state, seat, {
    query: { layout: options.layout, lookup: options.lookup },
    isFresh: false,
  });
  const { sessionId } = inspected.result;
  if (inspected.result.state !== "known" || sessionId === null) {
    return undefined;
  }
  return { sessionId, process: options.seatProcess };
}

function locateExplicitSession(
  state: RolloutState,
  seatLookup: SeatLookup,
  nativeSessionId: string,
): TranscriptSource | undefined {
  const { layout, lookup } = seatLookup;
  if (layout?.format === "processRecords") {
    return sourceIfCurrent(
      seatLookup,
      state.locator.findPinnedTranscript(layout, { ...lookup, sessionId: nativeSessionId }),
    );
  }
  if (layout?.format === "sessionFiles") {
    return sourceIfCurrent(
      seatLookup,
      state.locator.findSessionFile(layout, { ...lookup, sessionId: nativeSessionId }),
    );
  }
  return undefined;
}

function locateSource(
  state: RolloutState,
  seat: SeatName,
  options: { seatLookup: SeatLookup | undefined; nativeSessionId?: string | undefined },
): TranscriptSource | undefined {
  const { seatLookup, nativeSessionId } = options;
  if (seatLookup?.layout === undefined) {
    return undefined;
  }
  if (nativeSessionId !== undefined) {
    return locateExplicitSession(state, seatLookup, nativeSessionId);
  }
  const { layout, lookup, isCurrent } = seatLookup;
  const binding = boundTranscript(state, seat, {
    query: { layout, lookup, isCurrent },
  });
  if (binding.kind === "bound") {
    return sourceIfCurrent(seatLookup, binding.path);
  }
  if (binding.kind === "blocked") {
    return undefined;
  }
  switch (layout.format) {
    case "processRecords":
      return sourceIfCurrent(seatLookup, locateByRecord(state, seat, { layout, lookup, isCurrent }));
    case "dayFolders":
      return sourceIfCurrent(seatLookup, locateRollout(state, seat, { layout, lookup, isCurrent })?.path);
    case "sessionFiles":
      return sourceIfCurrent(
        seatLookup,
        locateSessionFilesTranscript(state, seat, {
          layout,
          lookup,
          seatProcess: processOf(state.deps, seat),
          isCurrent,
        }),
      );
    default: {
      const unreachable: never = layout;
      throw new Error(`unknown transcript layout ${JSON.stringify(unreachable)}`);
    }
  }
}

function runningSessionOf(
  state: RolloutState,
  seat: SeatName,
  options: { seatLookup: SeatLookup | undefined },
): { readonly sessionId: string; readonly process: SeatProcess | undefined } | undefined {
  const { seatLookup } = options;
  if (seatLookup?.layout !== undefined) {
    const binding = boundTranscript(state, seat, {
      query: {
        layout: seatLookup.layout,
        lookup: seatLookup.lookup,
        isCurrent: seatLookup.isCurrent,
      },
    });
    if (binding.kind === "bound") {
      if (!seatLookup.isCurrent()) {
        return undefined;
      }
      return { sessionId: binding.sessionId, process: processOf(state.deps, seat) };
    }
    if (binding.kind === "blocked") {
      return undefined;
    }
  }
  if (seatLookup?.layout?.format === "sessionFiles") {
    if (!seatLookup.isCurrent()) {
      return undefined;
    }
    return runningSessionFilesOf(state, seat, {
      layout: seatLookup.layout,
      lookup: seatLookup.lookup,
      seatProcess: processOf(state.deps, seat),
    });
  }
  if (seatLookup?.layout?.format !== "dayFolders") {
    return undefined;
  }
  const rollout = locateRollout(state, seat, {
    layout: seatLookup.layout,
    lookup: seatLookup.lookup,
    isCurrent: seatLookup.isCurrent,
  });
  if (rollout?.sessionId === undefined || !seatLookup.isCurrent()) {
    return undefined;
  }
  return { sessionId: rollout.sessionId, process: rollout.process };
}

function sessionQueryOf(deps: TranscriptAdapterDeps, seat: SeatName): SessionQuery | undefined {
  const query = lookupOf(deps, seat);
  if (query?.layout === undefined) {
    return undefined;
  }
  return { layout: query.layout, lookup: query.lookup, isCurrent: query.isCurrent };
}

export { locateSource, lookupOf, runningSessionOf, type SeatLookup, sessionQueryOf };
