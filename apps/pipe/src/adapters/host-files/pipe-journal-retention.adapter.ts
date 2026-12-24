import { existsSync, lstatSync, readdirSync, rmSync, statfsSync } from "node:fs";
import type { PathLease } from "@seatd/host/path-lease.port";
import { launchJournal } from "./pipe-action-ledger.adapter.ts";
import { readIdentityReceiptSync } from "./pipe-journal-dir.adapter.ts";

/*
 * How much disk the journals of one folder may hold together. The oldest ended ones go first. A journal that is still
 * written keeps running and gives up its own oldest files only when the ended ones were not enough.
 *
 * A folder may hold many thousands of journals, and the launcher that looks through them is relaying a program: it
 * takes them one at a time and lets everything else it waits on have a turn in between.
 */

/** Journals may hold a tenth of the disk they could have: what is free, and what they hold already. */
const DISK_SHARE = 10;
const DAY_MS = 86_400_000;
const SOURCE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const MANAGED = /^m-[\w-]+$/u;
const NAMES: Readonly<Record<RetentionOptions["folder"], RegExp | undefined>> = {
  sources: SOURCE,
  managed: MANAGED,
  asked: undefined,
};
const WHOLE = /^[1-9]\d*$/u;

interface RetentionOptions {
  /** The journal being written. */
  readonly directory: string;
  /**
   * Whose folder it is in. The launcher keeps every source's journal in one of its own and the daemon every managed
   * one's, and there its siblings share the budget. In a folder somebody asked for, nothing but this journal is ours.
   */
  readonly folder: "sources" | "managed" | "asked";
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

/** Whether a journal's directory is named as the daemon names them. Anybody else's is in a folder of their own. */
function isManagedName(directory: string): boolean {
  return MANAGED.test(directory.slice(directory.lastIndexOf("/") + 1));
}

/** Whether the daemon had a launch recorded at this very place. A copy says so of another. */
function isDaemonKept(directory: string): boolean {
  const launch = launchJournal(directory).load()?.value;
  return launch?.request.isDaemonKept === true && launch.registration?.scope === directory;
}

/** The bytes in a folder, and when any of it last changed. */
function heldAt(directory: string): StoredJournal {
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
}

/** Each of these in order, with a turn for everything else the process waits on before it. */
function* inTurns<Entry>(entries: readonly Entry[]): Generator<Promise<Entry>> {
  for (const entry of entries) {
    yield new Promise((resolve) => setImmediate(resolve, entry));
  }
}

class JournalRetention {
  readonly #options: RetentionOptions;
  readonly #root: string;
  readonly #names: RegExp | undefined;
  #sweeping: Promise<number> | undefined;

  constructor(options: RetentionOptions) {
    this.#options = options;
    this.#root = options.directory.slice(0, options.directory.lastIndexOf("/"));
    this.#names = NAMES[options.folder];
  }

  /**
   * What a folder holds, if it is a journal the keeper of this one made there. A name and a receipt are not enough,
   * since a copy has them too: the receipt has to be for this very place.
   */
  #storedAt(directory: string): StoredJournal | undefined {
    try {
      const identity = readIdentityReceiptSync(`${directory}/identity.json`);
      const isOwn = directory === this.#options.directory;
      if (identity === undefined || !(isOwn || this.#isMadeHere(directory, identity.source))) {
        return undefined;
      }
      return heldAt(directory);
    } catch (error: unknown) {
      if (error instanceof Error) {
        // Another launcher may have removed it, or it is damaged. Either way it is not known to be ours to remove.
        return undefined;
      }
      throw error;
    }
  }

  #isMadeHere(directory: string, source: string): boolean {
    if (this.#options.folder === "sources") {
      return directory === `${this.#root}/${source}`;
    }
    return isDaemonKept(directory);
  }

  #budget(held: number): number {
    const { budget } = this.#options;
    if (budget !== undefined && WHOLE.test(budget)) {
      return Number(budget);
    }
    const { bavail, bsize } = statfsSync(this.#options.directory);
    return Math.floor((bavail * bsize + held) / DISK_SHARE);
  }

  /** Whether a journal that nobody writes is over: its writer said so, or has been gone for a day. */
  #isOver({ directory, changedAt }: StoredJournal): boolean {
    if (this.#options.now() - changedAt > DAY_MS) {
      return true;
    }
    // A managed one may have ended a moment ago with a workflow still to read it.
    const identity = readIdentityReceiptSync(`${directory}/identity.json`);
    return (
      this.#options.folder === "sources" &&
      (identity?.isSealed === true || identity?.health === "closedUnsealed")
    );
  }

  /**
   * Removes a journal that is over, while its lease keeps everybody else from taking it up again. One that was written
   * to since it was counted stays: its place among the oldest is no longer the one it was given.
   */
  #remove({ directory, changedAt }: StoredJournal): boolean {
    const held = this.#options.lease.take(`${directory}/capture`);
    if (!held.ok) {
      return false;
    }
    let isRemoved = false;
    try {
      const journal = this.#storedAt(directory);
      if (journal?.changedAt === changedAt && this.#isOver(journal)) {
        rmSync(directory, { recursive: true, force: true });
        isRemoved = true;
      }
    } finally {
      if (isRemoved) {
        held.value.retire();
      } else {
        held.value.release();
      }
    }
    if (isRemoved && this.#options.folder === "managed") {
      // What the daemon kept beside it, which nobody needs without it.
      rmSync(`${directory}.seat`, { force: true });
      rmSync(`${directory}.stderr`, { force: true });
    }
    return isRemoved;
  }

  /**
   * Removes the oldest ended journals while all of them hold too much, and says how much this one may keep. Asked again
   * before it has answered, it gives both the one answer.
   */
  sweep(): Promise<number> {
    this.#sweeping ??= this.#sweepFolder().finally(() => {
      this.#sweeping = undefined;
    });
    return this.#sweeping;
  }

  async #sweepFolder(): Promise<number> {
    const { directory } = this.#options;
    const names = this.#names;
    if (names === undefined) {
      return this.#budget(this.#storedAt(directory)?.bytes ?? 0);
    }
    const stored: StoredJournal[] = [];
    for await (const name of inTurns(readdirSync(this.#root).filter((entry) => names.test(entry)))) {
      const journal = this.#storedAt(`${this.#root}/${name}`);
      if (journal !== undefined) {
        stored.push(journal);
      }
    }
    let held = stored.reduce((sum, journal) => sum + journal.bytes, 0);
    const budget = this.#budget(held);
    const live: StoredJournal[] = [];
    for await (const journal of inTurns(stored.toSorted((left, right) => left.changedAt - right.changedAt))) {
      if (held <= budget) {
        return budget;
      }
      // Another launcher may have removed it since it was counted.
      const isGone =
        !existsSync(journal.directory) ||
        (journal.directory !== directory && this.#isOver(journal) && this.#remove(journal));
      if (isGone) {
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
export { isManagedName, JournalRetention };
