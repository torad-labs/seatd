import type { FleetChange } from "@seatd/protocol/fleet";

interface Window {
  readonly cursor: string;
  readonly isReset: boolean;
  readonly events: readonly FleetChange[];
}

interface FleetFeed {
  note(change: Pick<FleetChange, "kind" | "id" | "at">): void;
  since(after: string | undefined): Window;
  wait(after: string, ended: Promise<unknown>): Promise<void>;
}

// Cursors identify this daemon and one boundary between events. A snapshot is always complete:
// after a restart or an evicted boundary, clients replace their view rather than inferring continuity.
const WINDOW_SIZE = 128;
export function createFleetFeed(epoch: string, limit: number = WINDOW_SIZE): FleetFeed {
  let sequence = 0;
  const cursorAt = (seq: number): string => `${epoch}:${seq}`;
  const changes: FleetChange[] = [];
  const listeners = new Set<() => void>();
  return {
    note({ kind, id, at }: Pick<FleetChange, "kind" | "id" | "at">): void {
      sequence += 1;
      changes.push({ kind, id, at, seq: sequence });
      if (changes.length > limit) {
        changes.shift();
      }
      for (const notify of listeners) {
        notify();
      }
      listeners.clear();
    },
    since(after: string | undefined): Window {
      const cursor = cursorAt(sequence);
      if (after === undefined || after === cursor) {
        return { cursor, isReset: false, events: [] };
      }
      const index = changes.findIndex((event) => cursorAt(event.seq - 1) === after);
      if (index < 0) {
        return { cursor, isReset: true, events: [] };
      }
      return { cursor, isReset: false, events: changes.slice(index) };
    },
    async wait(after: string, ended: Promise<unknown>): Promise<void> {
      if (after !== cursorAt(sequence)) {
        return;
      }
      const start = Promise.withResolvers<void>();
      listeners.add(start.resolve);
      try {
        await Promise.race([start.promise, ended]);
      } finally {
        listeners.delete(start.resolve);
      }
    },
  };
}
