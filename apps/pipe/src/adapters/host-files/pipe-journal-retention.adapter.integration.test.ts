import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import type { HeldPathLease, PathLease } from "@seatd/host/path-lease.port";
import { err, ok } from "@seatd/host/result";
import { CHILD, inFolder, TEXT } from "./_journal-scene.ts";
import { JournalRetention, type RetentionOptions } from "./pipe-journal-retention.adapter.ts";
import { openPipeJournalFiles } from "./pipe-journal-store.adapter.ts";

const SECOND_MS = 1000;
const DAY_MS = 86_400_000;
const PRIVATE = 0o700;
const BUDGET = 3000;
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

/** Ends a journal in a folder of its own, some time ago. */
function endedJournal(directory: string, agoMs: number): string {
  const opened = openPipeJournalFiles({ directory });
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

function sweep(directory: string, folder: RetentionOptions["folder"], lease: PathLease): number {
  const retention = new JournalRetention({
    directory,
    folder,
    lease,
    budget: String(BUDGET),
    now: (): number => NOW,
  });
  return retention.sweep();
}

const FREE = leasesHeldFor(new Set());

test("old journals go once all of them hold too much: the oldest ended first, never one in use", async () => {
  await inFolder((root) => {
    const [oldest = "", second = "", , , own = ""] = Array.from({ length: REPEATS }, (_, index) =>
      endedJournal(`${root}/${crypto.randomUUID()}`, (REPEATS - index) * SECOND_MS),
    );
    expect(sweep(own, "sources", leasesHeldFor(new Set([oldest])))).toBeLessThanOrEqual(BUDGET);
    expect(existsSync(oldest)).toBe(true);
    expect(existsSync(own)).toBe(true);
    expect(existsSync(second)).toBe(false);
  });
});

test("only what this folder's keeper made can go, whatever else is in there", async () => {
  await inFolder((root) => {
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
    for (const beside of [".seat", ".stderr"]) {
      writeFileSync(gone + beside, "");
    }
    const recent = endedJournal(`${root}/m-recent`, SECOND_MS);
    const own = endedJournal(`${root}/m-own`, 0);
    sweep(own, "managed", FREE);
    const left = readdirSync(root).map((name) => `${root}/${name}`);
    expect(left.toSorted()).toEqual([backup, foreign, kept, own, recent].toSorted());
  });
});

test("a folder somebody asked for is theirs, and nothing beside the journal in it is touched", async () => {
  await inFolder((root) => {
    const old = endedJournal(`${root}/${crypto.randomUUID()}`, 2 * DAY_MS);
    expect(sweep(endedJournal(`${root}/${crypto.randomUUID()}`, 0), "asked", FREE)).toBe(BUDGET);
    expect(existsSync(old)).toBe(true);
  });
});

test("a journal that somebody took up again in the meantime stays", async () => {
  await inFolder((root) => {
    const old = endedJournal(`${root}/m-old`, 2 * DAY_MS);
    const own = endedJournal(`${root}/m-own`, 0);
    // By the time its lease is free, whoever had it has written to it.
    const take: PathLease["take"] = (path: string): ReturnType<PathLease["take"]> => {
      writeFileSync(`${old}/watermarks.json`, "{}");
      return FREE.take(path);
    };
    sweep(own, "managed", { take, begin: take });
    expect(existsSync(old)).toBe(true);
  });
});
