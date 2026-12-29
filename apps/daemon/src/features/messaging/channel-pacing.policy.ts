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

function allowedAt(previous: Reservation | undefined, text: string, options: PaceOptions): number {
  if (previous === undefined) {
    return options.now;
  }
  let quietMs = options.limits.minIntervalMs;
  if (previous.text === text) {
    quietMs = Math.max(quietMs, options.limits.duplicateWindowMs);
  }
  return previous.at + quietMs;
}

/** Conservative spacing, not a claim about the receiver's remotely configured admission limits. */
export function createChannelPacer(startedAt: number): {
  /** Returns now when reserved or the first safe retry instant without spending the slot. */
  reserve(target: string, text: string, options: PaceOptions): number;
  cancel(target: string, reservedAt: number): void;
  warmAt(limits: PaceLimits): number;
} {
  const previous = new Map<string, Reservation>();
  return {
    // After restart the previous daemon may have sent this same body just before it stopped.
    warmAt: (limits: PaceLimits): number => startedAt + limits.duplicateWindowMs,
    cancel(target: string, reservedAt: number): void {
      if (previous.get(target)?.at === reservedAt) {
        previous.delete(target);
      }
    },
    reserve(target: string, text: string, options: PaceOptions): number {
      const at = Math.max(
        allowedAt(options.receipt, text, options),
        allowedAt(previous.get(target), text, options),
      );
      if (at > options.now) {
        return at;
      }
      previous.set(target, { at: options.now, text });
      return options.now;
    },
  };
}
