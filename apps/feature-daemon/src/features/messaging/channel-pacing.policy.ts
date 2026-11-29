interface PaceLimits {
  readonly minIntervalMs: number;
  readonly duplicateWindowMs: number;
}
interface Reservation {
  readonly at: number;
  readonly text: string;
}
interface PaceOptions {
  readonly now: number;
  readonly limits: PaceLimits;
  readonly receipt?: Reservation | undefined;
}

function quietElapsed(previous: Reservation | undefined, text: string, options: PaceOptions): boolean {
  if (previous === undefined) {
    return true;
  }
  let quietMs = options.limits.minIntervalMs;
  if (previous.text === text) {
    quietMs = Math.max(quietMs, options.limits.duplicateWindowMs);
  }
  return options.now - previous.at >= quietMs;
}

/** Conservative spacing, not a claim about the receiver's remotely configured admission limits. */
export function createChannelPacer(startedAt: number): {
  reserve(target: string, text: string, options: PaceOptions): boolean;
  cancel(target: string, reservedAt: number): void;
  isColdStarting(now: number, limits: PaceLimits): boolean;
} {
  const previous = new Map<string, Reservation>();
  return {
    isColdStarting: (now: number, limits: PaceLimits): boolean => now - startedAt < limits.duplicateWindowMs,
    cancel(target: string, reservedAt: number): void {
      if (previous.get(target)?.at === reservedAt) {
        previous.delete(target);
      }
    },
    reserve(target: string, text: string, options: PaceOptions): boolean {
      const { now, limits } = options;
      // After restart the previous daemon may have sent this same body just before it stopped.
      if (now - startedAt < limits.duplicateWindowMs) {
        return false;
      }
      // Receipt follows admission: connection/setup delay cannot compress the receiver's window.
      if (
        !(quietElapsed(options.receipt, text, options) && quietElapsed(previous.get(target), text, options))
      ) {
        return false;
      }
      previous.set(target, { at: now, text });
      return true;
    },
  };
}
