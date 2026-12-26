import { expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import type { HeldPathLease, PathLease } from "@seatd/host/path-lease.port";
import { err, ok } from "@seatd/host/result";
import { CHILD, inFolder, TEXT } from "./_journal-scene.ts";
import { launchJournal } from "./pipe-action-ledger.adapter.ts";
import { JournalRetention, type RetentionOptions } from "./pipe-journal-retention.adapter.ts";
import { openPipeJournalFiles } from "./pipe-journal-store.adapter.ts";

const SECOND_MS = 1000;
const DAY_MS = 86_400_000;
const THREE_DAYS_MS = 259_200_000;
const PRIVATE = 0o700;
const BUDGET = 3000;
const MANY = 20;
const MANY_BUDGET = 20_000;
const REPEATS = 5;
const NOW = Date.now();

/** Leases as the kernel holds them: those named are held by a program that still runs. */
function leasesHeldFor(live: ReadonlySet<string>): PathLease {
  const take: PathLease["take"] = (path: string): ReturnType<PathLease["take"]> => {
    if ([...live].some((directory) => path.startsWith(`${directory}/`))) {
      return err({ reason: "held", detail: "in use" });
    }
    const held: HeldPathLease = { release: () => undefined, retire: () => undefined };
    return ok(held);
  };
  return { take, begin: take };
}

/** What a launcher puts on record of the pipe a journal is of. */
function register(directory: string, source: string, isDaemonKept: boolean): void {
  const request = {
    launchKey: source,
    session: source,
    declaration: "d",
    cwd: "/",
    argv: ["-"],
    owner: "host",
  };
  launchJournal(directory).commit(0, {
    request: { ...request, ...(isDaemonKept && { isDaemonKept }) },
    status: "registered",
    registration: { source, generation: 1, child: 1, episode: source, scope: directory },
  });
}

/** Ends a journal in a folder of its own, some time ago. */
function endedJournal(directory: string, agoMs: number, isDaemonKept = true): string {
  const source = directory.slice(directory.lastIndexOf("/") + 1);
  const opened = openPipeJournalFiles({ directory, source });
  register(directory, source, isDaemonKept);
  const text = `${TEXT.repeat(REPEATS)}\n`;
  opened.journal.append({ kind: "output", descriptor: "stdout", text }, CHILD);
  opened.journal.seal(0);
  opened.close();
  const at = new Date(NOW - agoMs);
  for (const name of readdirSync(directory)) {
    utimesSync(`${directory}/${name}`, at, at);
  }
  return directory;
}

function sweep(
  directory: string,
  folder: RetentionOptions["folder"],
  lease: PathLease,
  budget = BUDGET,
): Promise<number> {
  const retention = new JournalRetention({
    directory,
    folder,
    lease,
    budget: String(budget),
    now: (): number => NOW,
  });
  return retention.sweep();
}

const FREE = leasesHeldFor(new Set());

test("old journals go once all of them hold too much: the oldest ended first, never one in use", async () => {
  await inFolder(async (root) => {
    const [oldest = "", second = "", , , own = ""] = Array.from({ length: REPEATS }, (_, index) =>
      endedJournal(`${root}/${crypto.randomUUID()}`, (REPEATS - index) * SECOND_MS),
    );
    expect(await sweep(own, "sources", leasesHeldFor(new Set([oldest])))).toBeLessThanOrEqual(BUDGET);
    expect(existsSync(oldest)).toBe(true);
    expect(existsSync(own)).toBe(true);
    expect(existsSync(second)).toBe(false);
  });
});

test("only what this folder's keeper made can go, whatever else is in there", async () => {
  await inFolder(async (root) => {
    const old = 2 * DAY_MS;
    // Named like a journal of the folder without being one, or a journal nobody made for this folder.
    const [backup, foreign] = [`${root}/m-backup`, `${root}/${crypto.randomUUID()}`];
    for (const directory of [backup, foreign]) {
      mkdirSync(directory, { mode: PRIVATE });
      writeFileSync(`${directory}/notes.txt`, TEXT.repeat(REPEATS * REPEATS));
      utimesSync(`${directory}/notes.txt`, new Date(NOW - old), new Date(NOW - old));
    }
    const kept = endedJournal(`${root}/${crypto.randomUUID()}`, old);
    const gone = endedJournal(`${root}/m-gone`, old);
    for (const beside of [".seat", ".stderr", ".work"]) {
      writeFileSync(gone + beside, "");
    }
    // A copy has the name, the receipt and the age, and is somebody's all the same.
    const copy = `${root}/m-copy`;
    cpSync(gone, copy, { recursive: true, preserveTimestamps: true });
    // Somebody asked for this one, by a name of their own.
    const asked = endedJournal(`${root}/m-asked`, old, false);
    const recent = endedJournal(`${root}/m-recent`, SECOND_MS);
    const own = endedJournal(`${root}/m-own`, 0);
    await sweep(own, "managed", FREE);
    const left = readdirSync(root).map((name) => `${root}/${name}`);
    expect(left.toSorted()).toEqual(
      [asked, backup, copy, foreign, kept, own, recent, `${root}/sweep.json`].toSorted(),
    );
  });
});

test("a folder somebody asked for is theirs, and nothing beside the journal in it is touched", async () => {
  await inFolder(async (root) => {
    const old = endedJournal(`${root}/${crypto.randomUUID()}`, 2 * DAY_MS);
    expect(await sweep(endedJournal(`${root}/${crypto.randomUUID()}`, 0), "asked", FREE)).toBe(BUDGET);
    expect(existsSync(old)).toBe(true);
  });
});

test("a journal that somebody took up again in the meantime stays", async () => {
  await inFolder(async (root) => {
    const old = endedJournal(`${root}/m-old`, 2 * DAY_MS);
    const own = endedJournal(`${root}/m-own`, 0);
    // By the time its lease is free, whoever had it has written to it.
    const take: PathLease["take"] = (path: string): ReturnType<PathLease["take"]> => {
      if (path.endsWith("/capture")) {
        writeFileSync(`${old}/watermarks.json`, "{}");
      }
      return FREE.take(path);
    };
    await sweep(own, "managed", { take, begin: take });
    expect(existsSync(old)).toBe(true);
  });
});

test("a damaged journal is passed over and free for others, and the ones after it still go", async () => {
  await inFolder(async (root) => {
    const own = endedJournal(`${root}/m-own`, 0);
    const damaged = endedJournal(`${root}/m-damaged`, THREE_DAYS_MS);
    const old = endedJournal(`${root}/m-old`, 2 * DAY_MS);
    const ended: string[] = [];
    const held: HeldPathLease = {
      release: () => ended.push("released"),
      retire: () => ended.push("retired"),
    };
    // It is damaged only once its lease is taken.
    const take: PathLease["take"] = (path: string): ReturnType<PathLease["take"]> => {
      if (!path.endsWith("/capture")) {
        return FREE.take(path);
      }
      writeFileSync(`${damaged}/launch-1`, "{");
      return ok(held);
    };
    await sweep(own, "managed", { take, begin: take });
    expect(ended).toEqual(["released", "retired"]);
    expect([existsSync(damaged), existsSync(old)]).toEqual([true, false]);
  });
});

/** Ended journals in one folder, oldest first. */
function manyEnded(root: string): string[] {
  return Array.from({ length: MANY }, (_, index) =>
    endedJournal(`${root}/${crypto.randomUUID()}`, (MANY - index) * SECOND_MS),
  );
}

test("a journal another sweep removed meanwhile counts as gone", async () => {
  await inFolder(async (root) => {
    const [alone, together] = [`${root}/alone`, `${root}/together`];
    mkdirSync(alone, { mode: PRIVATE });
    mkdirSync(together, { mode: PRIVATE });
    const sweepOwn = async (journals: readonly string[]): Promise<number> =>
      await sweep(journals.at(-1) ?? "", "sources", FREE, MANY_BUDGET);
    const [first, second] = [manyEnded(alone), manyEnded(together)];
    await sweepOwn(first);
    await Promise.all([sweepOwn(second), sweepOwn(second)]);
    const kept = first.filter((directory) => existsSync(directory)).length;
    expect(kept).toBeGreaterThan(1);
    expect(kept).toBeLessThan(MANY);
    expect(second.filter((directory) => existsSync(directory))).toHaveLength(kept);
  });
});

test("everything else gets a turn between journals, also while nothing is to go", async () => {
  await inFolder(async (root) => {
    const own = manyEnded(root).at(-1) ?? "";
    let turns = 0;
    const swept = new AbortController();
    const takeTurn = (): void => {
      turns += 1;
      if (!swept.signal.aborted) {
        setImmediate(takeTurn);
      }
    };
    setImmediate(takeTurn);
    await sweep(own, "sources", FREE, Number.MAX_SAFE_INTEGER);
    swept.abort();
    expect(turns).toBeGreaterThanOrEqual(MANY);
  });
});

test("a journal that ended after it was counted does not go in place of an older one", async () => {
  await inFolder(async (root) => {
    const [quiet = "", older = "", ...rest] = manyEnded(root);
    const own = rest.at(-1) ?? "";
    // It is the first to go, and is written to once the count is over, just before its turn.
    const take: PathLease["take"] = (path: string): ReturnType<PathLease["take"]> => {
      if (path.startsWith(`${quiet}/`)) {
        writeFileSync(`${quiet}/watermarks.json`, "{}");
      }
      return FREE.take(path);
    };
    await sweep(own, "sources", { take, begin: take }, MANY_BUDGET);
    expect([existsSync(quiet), existsSync(older)]).toEqual([true, false]);
  });
});
