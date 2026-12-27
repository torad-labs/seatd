import type { SeatName } from "#kernel/seat-name.ts";
import type { FeaturePorts } from "./feature-ports.port.ts";
import type { ExtensionWaits, ScreenView, SeatView, WaitEnding, WaitOutcome } from "./verb-extension.port.ts";

/** What one wait needs: how to read its view, how to hear that it may have changed, and when it is met. */
interface WaitSpec<View> {
  read(): View;
  /** Starts calling `recheck` on every change, and returns what stops it. */
  arm(recheck: () => void): () => void;
  until(view: View): boolean;
}

/** A wait not yet resolved, which the session's ending resolves. */
interface PendingWait {
  end(ending: WaitEnding): void;
}

interface SessionState {
  ending: WaitEnding | undefined;
  readonly pending: Set<PendingWait>;
}

function seatViewOf(features: WaitFeatures, seat: SeatName): SeatView {
  const row = features.seats.summary(seat);
  if (row === undefined || !features.seatChanges.hasCommittedRun(seat)) {
    const runless = { seat, pid: undefined, episodeLabel: undefined, exit: undefined };
    if (features.seats.isAttachable(seat)) {
      return { ...runless, state: "starting" };
    }
    return { ...runless, state: "absent" };
  }
  let state: SeatView["state"] = "running";
  if (row.hasExited) {
    state = "exited";
  }
  return { seat, state, pid: row.pid, episodeLabel: row.episodeLabel, exit: row.exit };
}

function screenViewOf(features: WaitFeatures, seat: SeatName): ScreenView {
  const read = features.screens.readFrame(seat);
  if (!read.ok) {
    return { seat, frame: undefined, hash: undefined };
  }
  return { seat, frame: read.value.frame, hash: read.value.hash };
}

/**
 * A screen is looked at again on every turn it is written, and on every change to the seat, which is
 * when it may have opened or closed. Closing drops its revision watchers, so each change watches the
 * screen that stands then, if one does.
 */
function armScreen(features: WaitFeatures, seat: SeatName, recheck: () => void): () => void {
  const onRevision = (): void => {
    recheck();
  };
  let unwatchRevision = features.screens.watchRevision(seat, onRevision);
  const unwatchSeat = features.seatChanges.watch(seat, (): void => {
    unwatchRevision();
    unwatchRevision = features.screens.watchRevision(seat, onRevision);
    recheck();
  });
  return (): void => {
    unwatchSeat();
    unwatchRevision();
  };
}

/**
 * Looks at once, then on every change, until `until` accepts the view or the session ends. A throw
 * from `until` rejects the wait, which fails the call; it never reaches the turn that made the change.
 */
function startWait<View>(state: SessionState, spec: WaitSpec<View>): Promise<WaitOutcome<View>> {
  return new Promise<WaitOutcome<View>>((resolve, reject) => {
    const ended = state.ending;
    if (ended !== undefined) {
      resolve({ kind: "ended", ending: ended, view: spec.read() });
      return;
    }
    let isSettled = false;
    let release = (): void => undefined;
    const pending: PendingWait = {
      end: (ending: WaitEnding): void => {
        settle(() => {
          resolve({ kind: "ended", ending, view: spec.read() });
        });
      },
    };
    function settle(answer: () => void): void {
      if (isSettled) {
        return;
      }
      isSettled = true;
      release();
      state.pending.delete(pending);
      answer();
    }
    function recheck(): void {
      if (isSettled) {
        return;
      }
      try {
        const view = spec.read();
        if (spec.until(view)) {
          settle(() => {
            resolve({ kind: "met", view });
          });
        }
      } catch (error) {
        settle(() => {
          reject(error);
        });
      }
    }
    state.pending.add(pending);
    release = spec.arm(recheck);
    recheck();
  });
}

/** What the waits read and watch: the seats' rows, the screens, and the feed of seat changes. */
export type WaitFeatures = Pick<FeaturePorts, "seats" | "screens" | "seatChanges">;

/** One waiting call's waits, and the one ending they all share. */
export interface WaitSession {
  readonly waits: ExtensionWaits;
  /**
   * Ends every wait still pending with this ending, and any wait asked for later at once with it. The
   * first ending holds, and only the first reaches `onEnded`.
   */
  end(ending: WaitEnding): void;
}

/**
 * The waits one waiting call is handed (docs/agent-integration.md, Waiting verbs). The dispatch ends the
 * session at the call's deadline, when its connection drops, when the daemon quiesces, and once the
 * call answered; `onEnded` hears the first of those.
 */
export function createWaitSession(
  features: WaitFeatures,
  onEnded: (ending: WaitEnding) => void,
): WaitSession {
  const state: SessionState = { ending: undefined, pending: new Set() };
  return {
    waits: {
      ended: (): Promise<WaitEnding> =>
        new Promise<WaitEnding>((resolve) => {
          if (state.ending === undefined) {
            state.pending.add({ end: resolve });
          } else {
            resolve(state.ending);
          }
        }),
      seat: (seat: SeatName, until: (view: SeatView) => boolean): Promise<WaitOutcome<SeatView>> =>
        startWait(state, {
          read: (): SeatView => seatViewOf(features, seat),
          arm: (recheck: () => void): (() => void) => features.seatChanges.watch(seat, recheck),
          until,
        }),
      screen: (seat: SeatName, until: (view: ScreenView) => boolean): Promise<WaitOutcome<ScreenView>> =>
        startWait(state, {
          read: (): ScreenView => screenViewOf(features, seat),
          arm: (recheck: () => void): (() => void) => armScreen(features, seat, recheck),
          until,
        }),
    },
    end: (ending: WaitEnding): void => {
      if (state.ending !== undefined) {
        return;
      }
      state.ending = ending;
      for (const pending of [...state.pending]) {
        pending.end(ending);
      }
      onEnded(ending);
    },
  };
}
