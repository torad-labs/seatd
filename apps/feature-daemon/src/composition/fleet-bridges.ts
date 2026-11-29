import type { SeatReader } from "#adapters/transcripts/seat-reader.types.ts";
import type { createTranscriptAdapter } from "#adapters/transcripts/transcript.adapter.ts";
import type { SeatProcess } from "#adapters/transcripts/transcript-locator.adapter.ts";
import type { DeclarationRepository } from "#features/declarations/declaration.repository.ts";
import type { DeclarationRead } from "#features/declarations/declaration.types.ts";
import type { DeclaredHarness, HarnessRules } from "#features/declarations/harness-rules.port.ts";
import type { HarnessProfile } from "#features/harnesses/harness.types.ts";
import { type HarnessCatalog, plainProfileOf } from "#features/harnesses/harness-catalog.policy.ts";
import { isDialogShowing } from "#features/harnesses/pane-dialog.policy.ts";
import type { SubmitPort } from "#features/messaging/submit.port.ts";
import type { ScreenService } from "#features/screen/screen.service.ts";
import type { EpisodeRepository } from "#features/seats/episode.repository.ts";
import type { SeatService } from "#features/seats/seat.service.ts";
import type {
  StatusActivityObservation,
  StatusDeclarationRead,
  StatusProcessActivityObservation,
} from "#features/status/status.types.ts";
import type { StatusActivityPort } from "#features/status/status-activity.port.ts";
import type { StatusDeclarationsPort } from "#features/status/status-declarations.port.ts";
import type { StatusEpisodesPort } from "#features/status/status-episodes.port.ts";
import type { StatusProcessPort } from "#features/status/status-process.port.ts";
import type { StatusScreenPort } from "#features/status/status-screen.port.ts";
import type { StatusTranscriptPort } from "#features/status/status-transcript.port.ts";
import { showsInputBox } from "#features/submit/input-line.policy.ts";
import type { SubmitService } from "#features/submit/submit.service.ts";
import type { Clock } from "#kernel/clock.port.ts";
import type { Logger } from "#kernel/logger.port.ts";
import { err, ok } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { submitTo, takesPipeTurns } from "./pipe-turn-submit.ts";
import { createProcessStartDating, type LeaderStart } from "./seat-process-start.ts";

/** The frame's rows without the empty ones a tall grid leaves under its content. */
function contentRows(frame: string): string[] {
  const rows = frame.split("\n");
  while (rows.length > 0 && rows.at(-1)?.trim() === "") {
    rows.pop();
  }
  return rows;
}

/** The transcript lookup the root builds once, for messaging to confirm against and status to read. */
export type TranscriptLookup = ReturnType<typeof createTranscriptAdapter>;

/**
 * Reads a declaration for a bridge that has no verb to refuse: the transcript lookup and the status
 * bend. A damaged row cannot be used: the transcript lookup reads it as absent, and status says it is
 * damaged. The first time each seat's damage is seen it is logged with the reason the repository gave,
 * which never repeats the cell.
 */
export function createDeclarationReader(
  rows: DeclarationRepository,
  logger: Logger,
): (seat: SeatName) => DeclarationRead | undefined {
  const reported = new Set<string>();
  return (seat: SeatName): DeclarationRead | undefined => {
    const read = rows.get(seat);
    if (read === undefined || read.ok) {
      return read;
    }
    const marker = `${seat}\u0000${read.error.reason}`;
    if (!reported.has(marker)) {
      reported.add(marker);
      logger.warn(
        "a stored declaration is damaged: status reports it damaged and transcripts read it as absent",
        {
          seat,
          reason: read.error.reason,
        },
      );
    }
    return read;
  };
}

/**
 * The profile of the harness a seat runs, from the executable it was launched as, so a seat the
 * host's `spawn` verb started is read as the harness it runs. Undefined for a seat the daemon does
 * not know, or one whose executable no profile describes.
 */
export function harnessOfSeat(
  seat: SeatName,
  deps: { readonly seats: SeatService; readonly harnesses: HarnessCatalog },
): HarnessProfile | undefined {
  const executable = deps.seats.executableOf(seat);
  if (executable === undefined) {
    return undefined;
  }
  return deps.harnesses.profileOfLaunch({ executable, isShell: deps.seats.isShellSeat(seat) });
}

/**
 * Declarations' view of the harness profiles: the harness a provider names, and which take an endpoint.
 * Both are read from the catalog at each call, so a reload of the profiles file reaches the next declare.
 */
export function declaredHarnessesOf(harnesses: HarnessCatalog): HarnessRules {
  return {
    harnessOf: (provider: string): DeclaredHarness | undefined =>
      harnesses.profileOf(provider) ?? plainProfileOf(provider),
    get endpointProviders(): readonly string[] {
      return harnesses.endpointProviders;
    },
  };
}

/** What messaging's view of submit is built from. */
export interface MessagingSubmitBridgeDeps {
  readonly seats: SeatService;
  readonly screens: ScreenService;
  readonly submit: SubmitService;
  /** The harness a seat runs, whose profile names the dialogs a paste is held behind and the input box it waits for. */
  harnessOf(seat: SeatName): HarnessProfile | undefined;
  isDaemonReady(): boolean;
}

/**
 * Messaging's view of submit and the screen: the closed-loop submit as it is, the shell wall as
 * seats keeps it, and the dialogs the seat's harness profile holds a paste behind and the input box
 * it waits for, read from its current frame. Every paste is paused once
 * the daemon is no longer ready: a row's turn then writes nothing, so the restart that follows a
 * quiesce drives the row as this daemon found it, and a cycle already running when the quiesce
 * lands pastes nothing more. A daemon that is stopping is not a modal, so the pause neither stamps
 * a modal hold nor runs down its 20 s (15-fleet-commands.md section 4.5).
 */
export function createMessagingSubmitBridge(deps: MessagingSubmitBridgeDeps): SubmitPort {
  const { seats, screens } = deps;
  return {
    // Messaging holds the seat's input turn around the whole actuation, so the loop runs inside it.
    submit: (
      seat: SeatName,
      text: string,
      sent?: { readonly at: number },
    ): ReturnType<SubmitPort["submit"]> => submitTo(deps, seat, { text, sent }),
    isShellSeat: (seat: SeatName): boolean => seats.isShellSeat(seat),
    isPipeSeat: (seat: SeatName): boolean => seats.isPipeSeat(seat),
    takesPipeTurns: (seat: SeatName): boolean => takesPipeTurns(deps, seat),
    isModalHeld: (seat: SeatName): boolean => {
      const frame = screens.readFrame(seat);
      return frame.ok && isDialogShowing(frame.value.frame, deps.harnessOf(seat)?.heldPasteDialogs ?? []);
    },
    isInputShown: (seat: SeatName): boolean => {
      const box = deps.harnessOf(seat)?.inputBox;
      if (box === undefined) {
        return true;
      }
      const frame = screens.readFrame(seat);
      return !frame.ok || showsInputBox(frame.value.frame, box);
    },
    isPaused: (): boolean => !deps.isDaemonReady(),
  };
}

/** Status's process section: the seats service's own row for the seat, tombstones included. */
export function createStatusProcessBridge(seats: Pick<SeatService, "summary">): StatusProcessPort {
  return {
    describe: (seat: SeatName): ReturnType<StatusProcessPort["describe"]> => {
      const row = seats.summary(seat);
      if (row === undefined) {
        return undefined;
      }
      return {
        pid: row.pid,
        hasExited: row.hasExited,
        exitCode: row.exit?.code,
        signal: row.exit?.signal,
        work: row.work,
        launch: row.launch,
      };
    },
  };
}

/** Status's screen section: the frame's hash, and the last line with anything on it. */
export function createStatusScreenBridge(screens: ScreenService): StatusScreenPort {
  return {
    readHash: (seat: SeatName): ReturnType<StatusScreenPort["readHash"]> => {
      const frame = screens.readFrame(seat);
      if (frame.ok) {
        return ok(frame.value.hash);
      }
      return err(frame.error);
    },
    lastLine: (seat: SeatName): string | undefined => {
      const frame = screens.readFrame(seat);
      if (!frame.ok) {
        return undefined;
      }
      return contentRows(frame.value.frame).at(-1)?.trim();
    },
  };
}

/** What status asks the seat reader for a seat's transcript. */
export type TranscriptReads = Pick<SeatReader, "transcript">;

/**
 * Activity combines the seat's processes and transcript, both read by the seat reader off the main loop, with the
 * PTY's evidence and the reloadable profile. The frame is read only for a profile with patterns to test it with.
 */
export function createStatusActivityBridge(deps: {
  readonly screens: ScreenService;
  readonly clock: Clock;
  harnessOf(seat: SeatName): HarnessProfile | undefined;
  readProcesses?(seat: SeatName): Promise<StatusProcessActivityObservation>;
  readonly transcripts?: TranscriptReads | undefined;
  startedAtOf?(seat: SeatName): number | undefined;
}): StatusActivityPort {
  return {
    read: async (seat: SeatName): Promise<StatusActivityObservation> => {
      const patterns = deps.harnessOf(seat)?.status;
      let transcriptRead: ReturnType<TranscriptReads["transcript"]> | undefined;
      if (patterns?.record !== undefined || patterns?.transcript !== undefined) {
        transcriptRead = deps.transcripts?.transcript(seat, {
          turn: patterns.transcript,
          record: patterns.record,
          hasAssistant: false,
        });
      }
      const [processes, evidence] = await Promise.all([deps.readProcesses?.(seat), transcriptRead]);
      const activity = deps.screens.activityOf(seat);
      let text: string | undefined;
      if (patterns !== undefined) {
        const frame = deps.screens.readFrame(seat);
        if (frame.ok) {
          text = frame.value.frame;
        }
      }
      return {
        turn: evidence?.turn,
        program: evidence?.program,
        observedAt: deps.clock.now(),
        openedAt: activity?.openedAt,
        startedAt: deps.startedAtOf?.(seat),
        lastOutputAt: activity?.lastOutputAt,
        frame: text,
        patterns,
        processes,
      };
    },
  };
}

/**
 * Status's episode section: the seat's live labeled episode. An operational seat's episode has no
 * label and reads as absent, as 15-fleet-commands.md section 5 says.
 */
export function createStatusEpisodesBridge(episodes: EpisodeRepository): StatusEpisodesPort {
  return {
    openFor: (seat: SeatName): ReturnType<StatusEpisodesPort["openFor"]> => {
      const open = episodes
        .listOpen()
        .filter((episode) => episode.seat === seat && episode.label !== undefined)
        .at(-1);
      if (open === undefined) {
        return undefined;
      }
      return { label: open.label, startedAt: open.startedAt };
    },
  };
}

/**
 * Status's declaration section: the stored row without its timestamps or endpoint, or that the seat's
 * row is damaged, which 15-fleet-commands.md section 5 keeps apart from a seat that never had one.
 */
export function createStatusDeclarationsBridge(
  readDeclaration: (seat: SeatName) => DeclarationRead | undefined,
): StatusDeclarationsPort {
  return {
    read: (seat: SeatName): StatusDeclarationRead => {
      const read = readDeclaration(seat);
      if (read === undefined) {
        return { kind: "none" };
      }
      if (!read.ok) {
        return { kind: "damaged" };
      }
      const declaration = read.value;
      return {
        kind: "declared",
        declaration: {
          seat: declaration.seat,
          provider: declaration.provider,
          workDir: declaration.workDir,
          model: declaration.model,
          effort: declaration.effort,
          extraArgs: declaration.extraArgs,
          harnessSessionId: declaration.harnessSessionId,
        },
      };
    },
  };
}

/** Status's last assistant text: the tail of the seat's transcript, read by the seat reader. */
export function createStatusTranscriptBridge(transcripts: TranscriptReads): StatusTranscriptPort {
  return {
    latestAssistant: async (seat: SeatName): Promise<string | undefined> =>
      (await transcripts.transcript(seat, { hasAssistant: true }))?.assistant,
  };
}

/**
 * The transcript lookup's view of a seat's process: the live leader's pid and its start (seat-process-start.ts). An
 * exited seat has none, so no transcript is ever found from a process that is gone (15-fleet-commands.md §8).
 */
export function createSeatProcessReader(deps: {
  readonly seats: Pick<SeatService, "summary">;
  readonly episodes: EpisodeRepository;
  /** How the kernel dates a seat's leader; without it a process is dated by its episode. */
  readonly leaderStart?: LeaderStart | undefined;
}): (seat: SeatName) => SeatProcess | undefined {
  const { seats, episodes } = deps;
  const dated = createProcessStartDating(deps.leaderStart);
  return (seat: SeatName): SeatProcess | undefined => {
    const row = seats.summary(seat);
    const pid = row?.pid;
    if (row === undefined || row.hasExited || pid === undefined) {
      return undefined;
    }
    const opened = episodes
      .listOpen()
      .filter((open) => open.seat === seat && episodes.get(open.id)?.pid === pid)
      .at(-1);
    if (opened === undefined) {
      return undefined;
    }
    const scope = episodes.get(opened.id)?.scope;
    return dated(seat, { pid, startedAtMs: opened.startedAt, scope, episode: String(opened.id) });
  };
}
