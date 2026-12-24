import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { ofThisPlatform } from "@seatd/host/_platform-tests";
import { createFlockPathLease } from "@seatd/host/darwin/flock-path-lease.adapter";
import { createAbstractPathLease } from "@seatd/host/linux/abstract-path-lease.adapter";
import type { PathLease } from "@seatd/host/path-lease.port";
import { type PipeTimer, SYSTEM_TIMER } from "../../pipe/pipe-timer.service.ts";
import { openPipeStreamV2 } from "../../stream-v2/pipe-stream-v2.service.ts";
import { inFolder, TEXT } from "./_journal-scene.ts";
import { JournalRetention } from "./pipe-journal-retention.adapter.ts";
import { openPipeJournalFiles } from "./pipe-journal-store.adapter.ts";

const JOURNALS = 300;
const SWEEPERS = 3;
const MINUTE_MS = 60_000;
const EXIT = 3;
const PRIVATE = 0o700;
const TIMEOUT_MS = 60_000;
const PROGRAM = `echo ready; read x; echo relayed; exit ${EXIT}`;

/** The leases of the host this runs on, held as a launcher holds them. */
const hostLease = ofThisPlatform({
  darwin: createFlockPathLease,
  linux: (): PathLease => createAbstractPathLease({ prefix: "sweep-test-" }),
});

/** Ended journals of other sources, oldest first, each as its launcher left it: leased once, and let go. */
function endedJournals(root: string, pathLease: PathLease): string[] {
  return Array.from({ length: JOURNALS }, () => {
    const source = crypto.randomUUID();
    const directory = `${root}/${source}`;
    const opened = openPipeJournalFiles({ directory, source });
    opened.journal.append({ kind: "output", descriptor: "stdout", text: TEXT }, { child: 1 });
    opened.journal.seal(0);
    opened.close();
    const lease = pathLease.begin(`${directory}/capture`);
    if (!lease.ok) {
      throw new Error(lease.error.detail);
    }
    lease.value.release();
    return directory;
  });
}

test(
  "a program's output and exit are relayed while old journals are being removed",
  async () => {
    await inFolder(async (root) => {
      const pathLease = hostLease();
      const old = endedJournals(root, pathLease);
      const newest = old.at(-1) ?? "";
      const sweeps: (() => void)[] = [];
      const timer: PipeTimer = {
        ...SYSTEM_TIMER,
        // The sweep is the first timer a session sets. It runs here when the test says so.
        after: (milliseconds: number, fire: () => void): (() => void) => {
          if (sweeps.length === 0) {
            sweeps.push(fire);
            return (): void => undefined;
          }
          return SYSTEM_TIMER.after(milliseconds, fire);
        },
      };
      const source = crypto.randomUUID();
      const session = openPipeStreamV2({
        directory: `${root}/${source}`,
        folder: "sources",
        source,
        cwd: root,
        argv: ["/bin/sh"],
        pathLease,
        signals: new Map(),
        timer,
        journalBytes: "1",
        err: (line: string): void => {
          throw new Error(line);
        },
      });
      const child = session.start(["/bin/sh", "-c", PROGRAM], {
        cwd: root,
        env: {},
        isStdoutRelayed: true,
      });
      const output = child.output?.[Symbol.asyncIterator]();
      const said = async (): Promise<string> => new TextDecoder().decode((await output?.next())?.value);
      expect(await said()).toBe("ready\n");

      for (const sweep of sweeps) {
        sweep();
      }
      await child.input?.write(new TextEncoder().encode("go\n"));
      expect(await said()).toBe("relayed\n");
      expect((await child.exited).code).toBe(EXIT);
      // Still to go when both arrived: the sweep was under way.
      expect(existsSync(newest)).toBe(true);

      await output?.next();
      await session.close(EXIT);
      expect(old.filter((directory) => existsSync(directory))).toEqual([]);
    });
  },
  TIMEOUT_MS,
);

/** Bytes that hold half of these journals. */
function halfOf(journals: readonly string[]): number {
  const bytes = journals.flatMap((directory) =>
    readdirSync(directory).map((name) => statSync(`${directory}/${name}`).size),
  );
  return Math.floor(bytes.reduce((sum, size) => sum + size, 0) / 2);
}

/** Launchers of their own, which all start to sweep one folder at once: how each ended, and what is left. */
async function sweptBy(
  sweepers: number,
  journals: readonly string[],
  budget: number,
): Promise<{ readonly exits: number[]; readonly left: number }> {
  const launchers = Array.from({ length: sweepers }, () =>
    Bun.spawn([process.execPath, `${import.meta.dir}/_sweeper.ts`, journals.at(-1) ?? "", String(budget)], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
    }),
  );
  await Promise.all(launchers.map((launcher) => launcher.stdout.getReader().read()));
  for (const launcher of launchers) {
    launcher.stdin.end();
  }
  const exits = await Promise.all(launchers.map((launcher) => launcher.exited));
  return { exits, left: journals.filter((directory) => existsSync(directory)).length };
}

test(
  "launchers that sweep one folder together remove no more than one would",
  async () => {
    await inFolder(async (root) => {
      const [alone, together] = [`${root}/alone`, `${root}/together`];
      mkdirSync(alone, { mode: PRIVATE });
      mkdirSync(together, { mode: PRIVATE });
      const [first, second] = [endedJournals(alone, hostLease()), endedJournals(together, hostLease())];
      const budget = halfOf(first);
      const one = await sweptBy(1, first, budget);
      expect(one.left).toBeLessThan(JOURNALS);
      expect(await sweptBy(SWEEPERS, second, budget)).toEqual({ exits: [0, 0, 0], left: one.left });
    });
  },
  TIMEOUT_MS,
);

/** A launcher of its own of this folder, whose clock the test sets. */
function retentionOf(
  directory: string,
  lease: PathLease,
  budget: number | undefined,
  now: () => number = Date.now,
): JournalRetention {
  return new JournalRetention({
    directory,
    folder: "sources",
    lease,
    budget: budget?.toString(),
    now,
  });
}

test(
  "what one launcher found answers for the others, until it is old",
  async () => {
    await inFolder(async (root) => {
      const pathLease = hostLease();
      const journals = endedJournals(root, pathLease);
      const own = journals.at(-1) ?? "";
      const budget = halfOf(journals);
      let now = Date.now();
      const sweep = async (): Promise<number> => await retentionOf(own, pathLease, budget, () => now).sweep();
      const kept = await sweep();
      const left = journals.filter((directory) => existsSync(directory));
      // More than the folder may hold again, all of it younger than what was left.
      const added = endedJournals(root, pathLease);
      expect(await sweep()).toBe(kept);
      expect(left.every((directory) => existsSync(directory))).toBe(true);
      now += 10 * MINUTE_MS;
      await sweep();
      expect(left.filter((directory) => existsSync(directory))).not.toEqual(left);
      expect(added.every((directory) => existsSync(directory))).toBe(false);
    });
  },
  TIMEOUT_MS,
);

test(
  "a journal that can take no more has old ones removed, however lately the folder was looked through",
  async () => {
    await inFolder(async (root) => {
      const pathLease = hostLease();
      const source = crypto.randomUUID();
      const directory = `${root}/${source}`;
      const budget = halfOf(endedJournals(root, pathLease));
      const retention = retentionOf(directory, pathLease, budget);
      let full: { readonly reason: string; readonly isPersistent: boolean } | undefined;
      const looked = Promise.withResolvers<number>();
      const opened = openPipeJournalFiles({
        directory,
        source,
        isRequired: false,
        failAppend: () => full,
        keptBytes: async (isAfterLoss: boolean): Promise<number> => {
          const kept = await retention.sweep(isAfterLoss);
          looked.resolve(kept);
          return kept;
        },
      });
      await retentionOf(directory, pathLease, budget).sweep();
      const added = endedJournals(root, pathLease);
      full = { reason: "ENOSPC", isPersistent: true };
      opened.journal.append({ kind: "output", descriptor: "stdout", text: TEXT }, { child: 1 });
      await looked.promise;
      expect(added.every((journal) => existsSync(journal))).toBe(false);
      opened.close();
    });
  },
  TIMEOUT_MS,
);

test("while another launcher looks through the folder, this one gives up nothing it cannot judge", async () => {
  await inFolder(async (root) => {
    const pathLease = hostLease();
    const journals = endedJournals(root, pathLease);
    const own = journals.at(-1) ?? "";
    const other = pathLease.begin(`${root}/sweep`);
    expect(other.ok).toBe(true);
    // Its share is not known without the look, so it is told to keep all it has.
    expect(await retentionOf(own, pathLease, undefined).sweep()).toBe(Number.MAX_SAFE_INTEGER);
    expect(await retentionOf(own, pathLease, 1).sweep()).toBe(1);
    expect(journals.every((directory) => existsSync(directory))).toBe(true);
  });
});
