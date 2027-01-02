import { existsSync, lstatSync, readdirSync, rmSync, statfsSync } from "node:fs";
import { replacePrivateFile } from "@seatd/host/files/private-file";
import type { HeldPathLease, PathLease, PathLeaseRefused } from "@seatd/host/path-lease.port";
import type { Result } from "@seatd/host/result";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { launchJournal } from "./pipe-action-ledger.adapter.ts";
import { readIdentityReceiptSync } from "./pipe-journal-dir.adapter.ts";
import { readPrivateRecordSync } from "./private-record.adapter.ts";

/*
 * How much disk the journals of one folder may hold together. The oldest ended ones go first. A journal that is still
 * written keeps running and gives up its own oldest files only when the ended ones were not enough.
 *
 * A folder may hold many thousands of journals, and the launcher that looks through them is relaying a program: it
 * takes them one at a time and lets everything else it waits on have a turn in between.
 *
 * The launchers that share a folder share this work. One at a time looks through it, under a lease of the folder, and
 * records what each journal may keep. That answers for all of them for a while.
 */

/** Journals may hold a tenth of the disk they could have: what is free, and what they hold already. */
const DISK_SHARE = 10;
const DAY_MS = 86_400_000;
/** How long one launcher's look through a folder answers for all of them. */
const SWEEP_EVERY_MS = 300_000;
const RECORD_BYTES = 256;
const PRIVATE_FILE_MODE = 0o600;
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
  /** How many journals the folder may hold besides. Small ones would be too many to look through before they fill it. */
  readonly most?: number | undefined;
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
  return launch?.request.isDaemonKept === true && launch.registration.scope === directory;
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

  /** The budget the user set, if any. */
  #fixedBudget(): number | undefined {
    const { budget } = this.#options;
    if (budget !== undefined && WHOLE.test(budget)) {
      return Number(budget);
    }
    return undefined;
  }

  #budget(held: number): number {
    const fixed = this.#fixedBudget();
    if (fixed !== undefined) {
      return fixed;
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
      rmSync(`${directory}.work`, { force: true });
    }
    return isRemoved;
  }

  /** The lease of looking through the folder. It is made by whoever looks first, and only given back after. */
  #takeFolder(): Result<HeldPathLease, PathLeaseRefused> {
    const path = `${this.#root}/sweep`;
    const taken = this.#options.lease.take(path);
    if (!taken.ok && taken.error.reason === "absent") {
      return this.#options.lease.begin(path);
    }
    return taken;
  }

  /** What the last look through the folder answered, if it was lately and under the same budget as this one's. */
  #recentAnswer(): number | undefined {
    const read = readPrivateRecordSync(`${this.#root}/sweep.json`, RECORD_BYTES);
    if (read.kind !== "record") {
      return undefined;
    }
    let record: JsonValue;
    try {
      record = JSON.parse(read.text);
    } catch (error: unknown) {
      if (error instanceof SyntaxError) {
        // Damaged: the next look writes it over.
        return undefined;
      }
      throw error;
    }
    if (!(isJsonObjectValue(record) && typeof record.at === "number" && typeof record.kept === "number")) {
      return undefined;
    }
    const age = this.#options.now() - record.at;
    if (age < 0 || age >= SWEEP_EVERY_MS || record.budget !== this.#options.budget) {
      return undefined;
    }
    return record.kept;
  }

  #record(kept: number): void {
    const record = { at: this.#options.now(), kept, budget: this.#options.budget };
    // One that is lost, or cannot be written as on a full disk, only has the next launcher look for itself.
    replacePrivateFile(`${this.#root}/sweep.json`, new TextEncoder().encode(JSON.stringify(record)), {
      mode: PRIVATE_FILE_MODE,
      unique: crypto.randomUUID(),
      isHidden: true,
      isSynced: false,
    });
  }

  /**
   * One launcher at a time looks through a folder. While another does, a recent answer serves. Without one this
   * journal's share cannot be known, and nothing of it is given up beyond a budget that was fixed.
   */
  async #sweepShared(names: RegExp): Promise<number> {
    const held = this.#takeFolder();
    if (!held.ok) {
      return this.#recentAnswer() ?? this.#fixedBudget() ?? Number.MAX_SAFE_INTEGER;
    }
    try {
      const kept = await this.#sweepFolder(names);
      this.#record(kept);
      return kept;
    } finally {
      held.value.release();
    }
  }

  /**
   * Removes the oldest ended journals while all of them hold too much, and says how much this one may keep. A recent
   * answer serves in place of a look, except after a write failed: then what takes the space goes now. Asked again
   * while a look is under way, it gives both the one answer, so that a launcher that closes waits for it.
   */
  sweep(isAfterLoss = false): Promise<number> {
    const names = this.#names;
    if (names === undefined) {
      return Promise.resolve(this.#budget(this.#storedAt(this.#options.directory)?.bytes ?? 0));
    }
    if (!isAfterLoss && this.#sweeping === undefined) {
      const recent = this.#recentAnswer();
      if (recent !== undefined) {
        return Promise.resolve(recent);
      }
    }
    this.#sweeping ??= this.#sweepShared(names).finally(() => {
      this.#sweeping = undefined;
    });
    return this.#sweeping;
  }

  async #sweepFolder(names: RegExp): Promise<number> {
    const { directory } = this.#options;
    const stored: StoredJournal[] = [];
    for await (const name of inTurns(readdirSync(this.#root).filter((entry) => names.test(entry)))) {
      const journal = this.#storedAt(`${this.#root}/${name}`);
      if (journal !== undefined) {
        stored.push(journal);
      }
    }
    let held = stored.reduce((sum, journal) => sum + journal.bytes, 0);
    const budget = this.#budget(held);
    const { most = Number.MAX_SAFE_INTEGER } = this.#options;
    let count = stored.length;
    const live: StoredJournal[] = [];
    for await (const journal of inTurns(stored.toSorted((left, right) => left.changedAt - right.changedAt))) {
      if (held <= budget && count <= most) {
        return budget;
      }
      // Another launcher may have removed it since it was counted.
      const isGone =
        !existsSync(journal.directory) ||
        (journal.directory !== directory && this.#isOver(journal) && this.#remove(journal));
      if (isGone) {
        held -= journal.bytes;
        count -= 1;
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
