import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, utimesSync } from "node:fs";
import type { HeldPathLease, PathLease } from "@seatd/host/path-lease.port";
import { err, ok } from "@seatd/host/result";
import type { PipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2.types";
import { openPipeJournalReader } from "./pipe-journal-reader.adapter.ts";
import { JournalRetention } from "./pipe-journal-retention.adapter.ts";
import { openPipeJournalFiles } from "./pipe-journal-store.adapter.ts";

const SEGMENT_BYTES = 4096;
const LINES = 100;
const KEPT_BYTES = 9000;
const TEXT_CHARS = 200;
const TEXT = "x".repeat(TEXT_CHARS);
const SECOND_MS = 1000;
const PRIVATE = 0o700;
const CHILD = { child: 1 };
const CATALOG = {
  kind: "catalog",
  catalogRev: 3,
  adapter: "raw",
  facts: {},
  actions: {},
  interfaces: [],
} as const;

async function inFolder(run: (root: string) => void | Promise<void>): Promise<void> {
  const root = realpathSync(mkdtempSync("/tmp/pipe-journal-roll-"));
  try {
    await run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function outputs(frames: readonly PipeStreamV2Frame[]): string[] {
  return frames.flatMap((frame) => {
    if (frame.kind === "output" && "text" in frame && frame.text !== undefined) {
      return [frame.text];
    }
    return [];
  });
}

function filesOf(directory: string): string[] {
  return readdirSync(directory).filter((name) => name.endsWith(".ndjson"));
}

test("a journal goes on in new files and reads as one, from any place in it", async () => {
  await inFolder((root) => {
    const directory = `${root}/journal`;
    const opened = openPipeJournalFiles({ directory, segmentBytes: SEGMENT_BYTES });
    const { journal } = opened;
    journal.append(CATALOG);
    const lines = Array.from({ length: LINES }, (_, index) => `${index} ${TEXT}\n`);
    for (const text of lines) {
      expect(journal.append({ kind: "output", descriptor: "stdout", text }, CHILD).ok).toBe(true);
    }
    const all = journal.after(0);
    expect(outputs(all)).toEqual(lines);
    expect(all.map((frame) => frame.seq)).toEqual(all.map((_, index) => index + 1));
    const middle = all.at(LINES / 2);
    expect(journal.range(middle?.seq ?? 0, middle?.seq ?? 0)).toEqual(
      [middle].filter((it) => it !== undefined),
    );
    expect(journal.seal(0).ok).toBe(true);
    opened.close();
    expect(filesOf(directory).length).toBeGreaterThan(2);

    const { reader } = openPipeJournalReader(directory);
    expect(outputs(reader.after(0))).toEqual(lines);
    expect(reader.identity()).toMatchObject({ isSealed: true, catalogRev: CATALOG.catalogRev });
  });
});

test("a journal over its budget loses its oldest files, and what is left can still be read", async () => {
  await inFolder((root) => {
    const directory = `${root}/journal`;
    const opened = openPipeJournalFiles({
      directory,
      segmentBytes: SEGMENT_BYTES,
      keptBytes: () => KEPT_BYTES,
    });
    opened.journal.append(CATALOG);
    opened.journal.append(
      {
        kind: "process",
        event: "started",
        pid: 1,
        parentPid: null,
        command: "demo",
        coverage: "partial",
      },
      CHILD,
    );
    for (let index = 0; index < LINES; index += 1) {
      opened.journal.append({ kind: "output", descriptor: "stdout", text: `${index} ${TEXT}\n` }, CHILD);
    }
    // Still open, and said long before what is kept.
    expect(opened.journal.snapshotAt().processes).toHaveLength(1);
    opened.journal.seal(0);
    opened.close();
    const { reader } = openPipeJournalReader(directory);
    const [first] = reader.after(0);
    expect(first).toMatchObject({ kind: "catalog", catalogRev: CATALOG.catalogRev });
    expect(first?.seq).toBeGreaterThan(1);
    expect(outputs(reader.after(0)).at(-1)).toBe(`${LINES - 1} ${TEXT}\n`);

    const reopened = openPipeJournalFiles({ directory, isExisting: true });
    expect(reopened.journal.identity().isSealed).toBe(true);
    reopened.close();
  });
});

test("frames the disk does not take still reach live readers, and the journal says what it lacks", async () => {
  await inFolder((root) => {
    const directory = `${root}/journal`;
    let failure: { reason: string; isPersistent: boolean } | undefined;
    const opened = openPipeJournalFiles({
      directory,
      isRequired: false,
      failAppend: () => failure,
    });
    const { journal } = opened;
    const live: PipeStreamV2Frame[] = [];
    journal.subscribe(
      { kind: "after", cursorSeq: 0 },
      { onFrame: (frame: PipeStreamV2Frame): boolean => live.push(frame) > 0 },
    );
    const say = (text: string): boolean =>
      journal.append({ kind: "output", descriptor: "stdout", text }, CHILD).ok;
    expect(say("kept\n")).toBe(true);
    failure = { reason: "ENOSPC", isPersistent: true };
    expect(say("lost 1\n")).toBe(true);
    expect(say("lost 2\n")).toBe(true);
    expect(journal.canAdmitInput()).toBe(true);
    expect(journal.health().kind).toBe("degraded");
    failure = undefined;
    expect(say("kept again\n")).toBe(true);
    expect(journal.health().kind).toBe("active");
    expect(journal.seal(0).ok).toBe(true);
    opened.close();

    expect(outputs(live)).toEqual(["kept\n", "lost 1\n", "lost 2\n", "kept again\n"]);
    const stored = openPipeJournalReader(directory).reader.after(0);
    expect(outputs(stored)).toEqual(["kept\n", "kept again\n"]);
    expect(stored.find((frame) => frame.kind === "gap")).toMatchObject({
      seq: 4,
      reason: "append-failed",
      detail: "2 frames could not be written: ENOSPC",
    });
  });
});

test("a journal whose end the disk does not take ends for its live readers all the same, unsealed", async () => {
  await inFolder((root) => {
    const opened = openPipeJournalFiles({
      directory: `${root}/journal`,
      isRequired: false,
      failAppend: () => ({ reason: "ENOSPC", isPersistent: true }),
    });
    let hasEnded = false;
    const live: PipeStreamV2Frame[] = [];
    opened.journal.subscribe(
      { kind: "after", cursorSeq: 0 },
      {
        onFrame: (frame: PipeStreamV2Frame): boolean => live.push(frame) > 0,
        onEnd(): void {
          hasEnded = true;
        },
      },
    );
    opened.journal.append({ kind: "output", descriptor: "stdout", text: "said\n" }, CHILD);
    opened.journal.seal(0);
    opened.close();
    expect(live.map((frame) => frame.kind)).toEqual(["output", "closed"]);
    expect(live.at(-1)).toMatchObject({ isSealed: false });
    expect(hasEnded).toBe(true);
  });
});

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

test("old journals go once all of them hold too much: the oldest ended first, never one in use", async () => {
  await inFolder((root) => {
    const budget = 3000;
    const now = Date.now();
    const count = 5;
    const text = `${TEXT.repeat(count)}\n`;
    const made = Array.from({ length: count }, (_, index): string => {
      const directory = `${root}/${crypto.randomUUID()}`;
      const opened = openPipeJournalFiles({ directory });
      opened.journal.append({ kind: "output", descriptor: "stdout", text }, CHILD);
      opened.journal.seal(0);
      opened.close();
      const at = new Date(now - (count - index) * SECOND_MS);
      for (const name of readdirSync(directory)) {
        utimesSync(`${directory}/${name}`, at, at);
      }
      return directory;
    });
    const [oldest, second, , , own] = made;
    mkdirSync(`${root}/notes`, { mode: PRIVATE });
    const retention = new JournalRetention({
      directory: own ?? "",
      lease: leasesHeldFor(new Set([oldest ?? ""])),
      budget: String(budget),
      now: () => now,
    });
    expect(retention.sweep()).toBeLessThanOrEqual(budget);
    const left = readdirSync(root);
    expect(left).toContain("notes");
    expect(left.map((name) => `${root}/${name}`)).toContain(oldest ?? "");
    expect(left.map((name) => `${root}/${name}`)).toContain(own ?? "");
    expect(left.map((name) => `${root}/${name}`)).not.toContain(second ?? "");
  });
});
