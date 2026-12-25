import { expect, test } from "bun:test";
import type { JournalRepository, JournalSeq } from "./journal.repository.ts";

const BEFORE_CUTOFF = 1000;
const CUTOFF = 2000;
const AFTER_CUTOFF = 2001;
const RECORD = { kind: "seatd_daemon_started", seat: undefined, episode: undefined } as const;

/** What every journal store does with its old records. `start` is a position before any record's. */
export function runJournalPruneContract(
  name: string,
  options: { create(now: () => number): JournalRepository; readonly start: JournalSeq },
): void {
  test(`${name} prunes old records, oldest first and a step at a time, and never gives a sequence twice`, () => {
    let at = BEFORE_CUTOFF;
    const journal = options.create(() => at);
    const appendAt = (when: number): JournalSeq => {
      at = when;
      return journal.append({ ...RECORD, body: {} });
    };
    const kept = (): readonly JournalSeq[] => journal.since(options.start, 10).map((entry) => entry.seq);

    appendAt(BEFORE_CUTOFF);
    const second = appendAt(BEFORE_CUTOFF);
    const atCutoff = appendAt(CUTOFF);
    const recent = appendAt(AFTER_CUTOFF);
    expect(journal.prune(CUTOFF, 1)).toBe(1);
    expect(kept()).toEqual([second, atCutoff, recent]);
    expect(journal.prune(CUTOFF, 10)).toBe(2);
    expect(kept()).toEqual([recent]);

    // A reader that resumes after the newest record still finds the ones appended since.
    expect(journal.prune(AFTER_CUTOFF, 10)).toBe(0);
    const next = appendAt(AFTER_CUTOFF);
    expect(journal.since(recent, 10).map((entry) => entry.seq)).toEqual([next]);
    expect(journal.prune(AFTER_CUTOFF, 10)).toBe(1);
    expect(kept()).toEqual([next]);
  });
}
