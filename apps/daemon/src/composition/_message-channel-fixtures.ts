import {
  hostPidDomain,
  type Inbox,
  inbox,
  invalidateTranscript,
  register,
  removePath,
  type TranscriptChange,
  transcript,
} from "#adapters/transcripts/_message-channel-files.ts";
import { processScopeFixture } from "#adapters/transcripts/_process-scope-fixtures.ts";
import { withAsyncHome } from "#adapters/transcripts/_transcript-locator-fixtures.ts";
import { holdRollouts } from "#adapters/transcripts/_transcript-rollouts.ts";
import type {
  ProcessObserver,
  ProcessOwner,
  ProcessWriters,
} from "#adapters/transcripts/process-observation.types.ts";
import { createTranscriptAdapter } from "#adapters/transcripts/transcript.adapter.ts";
import type { SeatProcess } from "#adapters/transcripts/transcript-locator.adapter.ts";
import { builtInProfileOf } from "#features/harnesses/configured-profile.policy.ts";
import type { RecordedStartForm, TranscriptLayout } from "#features/harnesses/harness.types.ts";
import type { MessageChannel } from "#features/messaging/message-channel.port.ts";
import type { SeatProcessObservation } from "#features/seats/seat-process-inspection.port.ts";
import { createSessionBindingRepositoryMemory } from "#features/sessions/session-binding.repository.memory.ts";
import { seatNamed } from "#kernel/_seat-names.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { createMessageChannels } from "./message-channels.ts";

/** The environment variable an owned root is named by. */
const OWNED_ROOT_KEY = "SEATD_TEST_ROOT";

type Selection = "known" | "bound" | "none";
type Sessions = ReturnType<typeof createTranscriptAdapter>;

interface MessageChannelWorld {
  readonly channel: MessageChannel;
  readonly sessions: Sessions;
  readonly seat: SeatName;
  invalidateTranscript(change: TranscriptChange): void;
  removeWantedRegistration(): void;
  removeOtherRegistration(): void;
  setObservationMissing(isMissing: boolean): void;
  advance(ms: number): void;
  readonly pacing: { minIntervalMs: number; duplicateWindowMs: number; maxOutstanding: number };
  readonly wanted: Inbox;
  readonly other: Inbox;
}

/** The forms the shipped Claude profile reads a record's start in, which Claude Code writes on each platform. */
function claudeStartForms(): readonly RecordedStartForm[] | undefined {
  const shipped = builtInProfileOf("claude").transcripts;
  if (shipped?.format !== "processRecords") {
    throw new Error("the shipped Claude profile names no process records");
  }
  return shipped.procStartForms;
}

function layoutFor(home: string): TranscriptLayout {
  return {
    format: "processRecords",
    recordsDir: `${home}/.claude/sessions`,
    projectsDir: `${home}/.claude/projects`,
    procStartForms: claudeStartForms(),
  };
}

function sessionsFor(home: string, owner: SeatProcess, observer: ProcessObserver): Sessions {
  return createTranscriptAdapter({
    homeDir: home,
    processObserver: observer,
    sessionBindings: createSessionBindingRepositoryMemory(),
    getDeclaration: () => ({ provider: "claude", workDir: home }),
    layoutOf: () => layoutFor(home),
    getProcess: () => owner,
    listSeatProcesses: () => [],
  });
}

function channelFor(
  home: string,
  sessions: Sessions,
  process: { readonly owner: SeatProcess; readonly observer: ProcessObserver },
  timing: {
    now(): number;
    readonly pacing: { minIntervalMs: number; duplicateWindowMs: number; maxOutstanding: number };
  },
): MessageChannel {
  return createMessageChannels({
    clock: timing,
    homeDir: home,
    observer: process.observer,
    pidDomain: hostPidDomain(),
    sessions,
    isPipeSeat: () => true,
    processOf: () => process.owner,
    envOf: () => ({}),
    harnessOf: () => ({
      ...builtInProfileOf("claude"),
      transcripts: layoutFor(home),
      messageChannel: "claudePeer",
      messagePacing: timing.pacing,
    }),
  });
}

interface OwnedRoot {
  readonly home: string;
  readonly observer: ProcessObserver;
  readonly process: SeatProcess;
  /** The folder the seat was launched with in OWNED_ROOT_KEY, which its layout's folders are read under. */
  readonly launchRoot: string;
}

/** What the seat's harness is known by: its name, the session it declares, and what its records call their identity. */
interface OwnedSession {
  readonly seat: string;
  readonly provider: string;
  readonly sessionId: string;
  readonly pidField: string;
  readonly procStartField: string;
}

/** A message channel and transcript lookup over one real process whose layout names its root by OWNED_ROOT_KEY. */
function ownedRootMessaging(
  { home, observer, process, launchRoot }: OwnedRoot,
  session: OwnedSession,
): Pick<MessageChannelWorld, "channel" | "seat" | "sessions"> {
  const template = `\${${OWNED_ROOT_KEY}}`;
  const layout: TranscriptLayout = {
    format: "processRecords",
    recordsDir: `${template}/.claude/sessions`,
    projectsDir: `${template}/.claude/projects`,
    pidField: session.pidField,
    procStartField: session.procStartField,
    procStartForms: claudeStartForms(),
  };
  const launchEnv = { [OWNED_ROOT_KEY]: launchRoot };
  const sessions = createTranscriptAdapter({
    homeDir: home,
    processObserver: observer,
    sessionBindings: createSessionBindingRepositoryMemory(),
    getDeclaration: () => ({
      provider: session.provider,
      workDir: home,
      harnessSessionId: session.sessionId,
    }),
    layoutOf: () => layout,
    getLaunchEnv: () => launchEnv,
    getProcess: () => process,
    listSeatProcesses: () => [],
  });
  const channel = createMessageChannels({
    clock: { now: () => 0 },
    homeDir: home,
    observer,
    pidDomain: hostPidDomain(),
    sessions,
    isPipeSeat: () => true,
    processOf: () => process,
    envOf: () => launchEnv,
    harnessOf: () => ({
      ...builtInProfileOf("claude"),
      transcripts: layout,
      messagePacing: { minIntervalMs: 1, duplicateWindowMs: 0, maxOutstanding: 1 },
    }),
  });
  return { channel, seat: seatNamed(session.seat), sessions };
}

function bindWanted(sessions: Sessions, seat: SeatName): void {
  const inspected = sessions.inspectSession(seat);
  const selected = sessions.bindSession(seat, {
    selection: inspected.selection ?? "",
    sessionId: "wanted-session",
  });
  if (!selected.ok) {
    throw new Error(selected.reason);
  }
}

function openPaths(selection: Selection, path: string, isWanted: boolean): string[] {
  if (selection === "bound" || (selection === "known" && isWanted)) {
    return [path];
  }
  return [];
}

/** An observer that answers as `real` does, or unknown while the test says its scope cannot be read. */
function missableObserver(real: ProcessObserver): {
  readonly observer: ProcessObserver;
  setMissing(isMissing: boolean): void;
} {
  let isObservationMissing = false;
  const observer: ProcessObserver = {
    observe: (target: ProcessOwner, options?: { readonly isFresh?: boolean }): SeatProcessObservation => {
      if (isObservationMissing) {
        return { kind: "unknown", sampledAt: Date.now(), reason: "scope observation temporarily incomplete" };
      }
      return real.observe(target, options);
    },
    revalidate: (target: ProcessOwner, observation: SeatProcessObservation): boolean =>
      real.revalidate(target, observation),
    lineage: real.lineage,
    writers: (target: ProcessOwner, options?: { readonly isFresh?: boolean }): ProcessWriters => {
      if (isObservationMissing) {
        return { kind: "unknown" };
      }
      return real.writers(target, options);
    },
    startAs: real.startAs,
  };
  return {
    observer,
    setMissing: (isMissing: boolean): void => {
      isObservationMissing = isMissing;
    },
  };
}

// Real registrations, writable transcripts, binding repository, process observation and Unix sockets.
async function withMessageChannelWorld(
  selection: Selection,
  run: (world: MessageChannelWorld) => Promise<void>,
): Promise<void> {
  await withAsyncHome(async (home) => {
    const wantedPath = transcript(home, "wanted-session");
    const otherPath = transcript(home, "other-session");
    await using wanted = await holdRollouts(openPaths(selection, wantedPath, true));
    await using other = await holdRollouts(openPaths(selection, otherPath, false));
    const scope = processScopeFixture([wanted.process, other.process]);
    const owner = { ...wanted.process, scope: scope.scope };
    const seat = seatNamed("bound-recipient");
    const records = `${home}/.claude/sessions`;
    const { observer, setMissing } = missableObserver(scope.observer);
    const sessions = sessionsFor(home, owner, observer);
    let now = 0;
    const pacing = { minIntervalMs: 1, duplicateWindowMs: 0, maxOutstanding: 1 };
    const timing = { now: () => now, pacing };
    if (selection === "bound") {
      bindWanted(sessions, seat);
    }
    const wantedInbox = inbox(`${home}/wanted.sock`);
    const otherInbox = inbox(`${home}/other.sock`);
    try {
      register(records, wanted.process.pid, "wanted-session", `${home}/wanted.sock`);
      register(records, other.process.pid, "other-session", `${home}/other.sock`);
      const inspected = sessions.inspectSession(seat);
      if (inspected.state !== selection) {
        throw new Error(`fixture did not establish ${selection}: ${inspected.reason}`);
      }
      await run({
        channel: channelFor(home, sessions, { owner, observer }, timing),
        setObservationMissing: setMissing,
        pacing,
        advance: (ms: number) => {
          now += ms;
        },
        sessions,
        seat,
        invalidateTranscript: (change: TranscriptChange) => invalidateTranscript(wantedPath, change),
        removeWantedRegistration: () => removePath(`${records}/${wanted.process.pid}.json`),
        removeOtherRegistration: () => removePath(`${records}/${other.process.pid}.json`),
        wanted: wantedInbox,
        other: otherInbox,
      });
    } finally {
      wantedInbox.server.stop(true);
      otherInbox.server.stop(true);
    }
  });
}

export type { MessageChannelWorld };
export { bindWanted, layoutFor, OWNED_ROOT_KEY, ownedRootMessaging, sessionsFor, withMessageChannelWorld };
