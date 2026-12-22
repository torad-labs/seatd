import { lstatSync, readdirSync, rmSync, statfsSync } from "node:fs";
import type { PathLease } from "@seatd/host/path-lease.port";
import { readIdentityReceiptSync } from "./pipe-journal-dir.adapter.ts";

/*
 * How much disk the journals of one folder may hold together. The oldest ended ones go first. A journal that is still
 * written keeps running and gives up its own oldest files only when the ended ones were not enough.
 */

/** Journals may hold a tenth of the disk they could have: what is free, and what they hold already. */
const DISK_SHARE = 10;
const DAY_MS = 86_400_000;
const SOURCE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const MANAGED = /^m-[\w-]+$/u;
const WHOLE = /^[1-9]\d*$/u;

interface RetentionOptions {
  /** The journal being written. Its siblings in the same folder share the budget. */
  readonly directory: string;
  readonly lease: PathLease;
  /** A fixed budget in bytes, in place of the share of the disk. */
  readonly budget: string | undefined;
  now(): number;
}

interface StoredJournal {
  readonly directory: string;
  readonly bytes: number;
  readonly changedAt: number;
}

function isGone(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function storedAt(directory: string): StoredJournal | undefined {
  try {
    let bytes = 0;
    let changedAt = 0;
    for (const name of readdirSync(directory)) {
      const stat = lstatSync(`${directory}/${name}`, { throwIfNoEntry: false });
      if (stat?.isFile() === true) {
        bytes += stat.size;
        changedAt = Math.max(changedAt, stat.mtimeMs);
      }
    }
    return { directory, bytes, changedAt };
  } catch (error: unknown) {
    // Another launcher keeps the same budget and may have removed it.
    if (isGone(error)) {
      return undefined;
    }
    throw error;
  }
}

/** A managed journal has files of the daemon's beside it, which nobody needs once it is gone. */
function remove(directory: string): void {
  for (const path of [directory, `${directory}.seat`, `${directory}.stderr`]) {
    rmSync(path, { recursive: true, force: true });
  }
}

class JournalRetention {
  readonly #options: RetentionOptions;
  readonly #root: string;
  readonly #names: RegExp | undefined;

  constructor(options: RetentionOptions) {
    this.#options = options;
    const place = options.directory.lastIndexOf("/");
    this.#root = options.directory.slice(0, place);
    // A folder the caller chose holds whatever the caller put there. Only folders of journals are swept.
    this.#names = [SOURCE, MANAGED].find((names) => names.test(options.directory.slice(place + 1)));
  }

  #budget(held: number): number {
    const { budget } = this.#options;
    if (budget !== undefined && WHOLE.test(budget)) {
      return Number(budget);
    }
    const { bavail, bsize } = statfsSync(this.#options.directory);
    return Math.floor((bavail * bsize + held) / DISK_SHARE);
  }

  /** Whether nobody writes a journal any more: its writer said it ended, or has been gone for a day. */
  #isDisposable({ directory, changedAt }: StoredJournal): boolean {
    const held = this.#options.lease.take(`${directory}/capture`);
    if (held.ok) {
      held.value.release();
    } else if (held.error.reason === "held") {
      return false;
    }
    if (this.#options.now() - changedAt > DAY_MS) {
      return true;
    }
    // A managed one may have ended a moment ago with a workflow still to read it.
    const identity = readIdentityReceiptSync(`${directory}/identity.json`);
    return this.#names === SOURCE && (identity?.isSealed === true || identity?.health === "closedUnsealed");
  }

  /** Removes the oldest ended journals while all of them hold too much, and says how much this one may keep. */
  sweep(): number {
    const { directory } = this.#options;
    const own = storedAt(directory);
    if (this.#names === undefined) {
      return this.#budget(own?.bytes ?? 0);
    }
    const names = this.#names;
    const stored = readdirSync(this.#root)
      .filter((name) => names.test(name))
      .map((name) => storedAt(`${this.#root}/${name}`))
      .filter((journal) => journal !== undefined);
    let held = stored.reduce((sum, journal) => sum + journal.bytes, 0);
    const budget = this.#budget(held);
    const live: StoredJournal[] = [];
    for (const journal of stored.toSorted((left, right) => left.changedAt - right.changedAt)) {
      if (held <= budget) {
        return budget;
      }
      if (journal.directory !== directory && this.#isDisposable(journal)) {
        remove(journal.directory);
        held -= journal.bytes;
      } else {
        live.push(journal);
      }
    }
    if (held <= budget) {
      return budget;
    }
    return Math.floor(budget / Math.max(1, live.length));
  }
}

export type { RetentionOptions };
export { JournalRetention };
