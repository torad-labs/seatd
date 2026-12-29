import type { PipeStreamV2Frame } from "@seatd/protocol/pipe-stream.types";
import type { PipeJournalListener, PipeJournalSubscription } from "./pipe-journal.port.ts";

interface ReplaySource {
  /** The frames after the reader's cursor. */
  readonly frames: Iterable<PipeStreamV2Frame>;
  /** Whether nothing follows them. */
  readonly isEnded: boolean;
}

interface JournalBroker {
  subscribe(listener: PipeJournalListener, source: ReplaySource): PipeJournalSubscription;
  publish(frame: PipeStreamV2Frame): void;
}

/** Hands each frame to every live reader of a journal, however many there are, after what the reader missed. */
function createJournalBroker(): JournalBroker {
  const readers = new Set<PipeJournalListener>();
  return {
    subscribe(listener: PipeJournalListener, { frames, isEnded }: ReplaySource): PipeJournalSubscription {
      const subscription: PipeJournalSubscription = {
        unsubscribe(): void {
          readers.delete(listener);
        },
      };
      for (const frame of frames) {
        if (!listener.onFrame(frame)) {
          return subscription;
        }
      }
      if (isEnded) {
        listener.onEnd?.();
      } else {
        readers.add(listener);
      }
      return subscription;
    },
    publish(frame: PipeStreamV2Frame): void {
      for (const reader of readers) {
        if (!reader.onFrame(frame)) {
          readers.delete(reader);
        }
      }
      if (frame.kind === "closed") {
        for (const reader of readers) {
          reader.onEnd?.();
        }
        readers.clear();
      }
    },
  };
}

export type { JournalBroker };
export { createJournalBroker };
