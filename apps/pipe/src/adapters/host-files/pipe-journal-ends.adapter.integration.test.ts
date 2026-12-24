import { expect, test } from "bun:test";
import { appendFileSync, readFileSync } from "node:fs";
import type { PipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2.types";
import { FrameRange } from "../../stream-v2/pipe-frame-range.service.ts";
import { CATALOG, CHILD, filesOf, inFolder, outputs, TEXT } from "./_journal-scene.ts";
import { openPipeJournalReader } from "./pipe-journal-reader.adapter.ts";
import { openPipeJournalFiles } from "./pipe-journal-store.adapter.ts";

/* Where a journal's end, its readers and its disk meet. */

const FULL = { reason: "ENOSPC", isPersistent: true };
const SEGMENT_BYTES = 262_144;
const KEPT_BYTES = 600_000;
/** More than the recent frames that are kept at hand. */
const MANY = 8000;

type Journal = ReturnType<typeof openPipeJournalFiles>["journal"];

function say(journal: Journal, text: string): boolean {
  return journal.append({ kind: "output", descriptor: "stdout", text }, CHILD).ok;
}

function sayMany(journal: Journal, from = 0): string[] {
  return Array.from({ length: MANY }, (_, index) => `${from + index} ${TEXT}\n`).filter((text) =>
    say(journal, text),
  );
}

test("the end stays in the file it falls in, however full that is", async () => {
  await inFolder((root) => {
    const directory = `${root}/journal`;
    const opened = openPipeJournalFiles({ directory, segmentBytes: 1 });
    opened.journal.append(CATALOG);
    say(opened.journal, "one\n");
    const files = filesOf(directory).length;
    expect(opened.journal.seal(0).ok).toBe(true);
    opened.close();
    expect(filesOf(directory)).toHaveLength(files);
    expect(openPipeJournalReader(directory).reader.after(0).at(-1)).toMatchObject({
      kind: "closed",
      isSealed: true,
    });
  });
});

test("a journal that lacks only its end is not sealed for anyone", async () => {
  await inFolder((root) => {
    const directory = `${root}/journal`;
    let failure: typeof FULL | undefined;
    const opened = openPipeJournalFiles({ directory, isRequired: false, failAppend: () => failure });
    const live: PipeStreamV2Frame[] = [];
    opened.journal.subscribe(
      { kind: "after", cursorSeq: 0 },
      { onFrame: (frame: PipeStreamV2Frame): boolean => live.push(frame) > 0 },
    );
    say(opened.journal, "one\n");
    failure = FULL;
    expect(opened.journal.seal(0)).toMatchObject({ ok: true, frame: { isSealed: false } });
    opened.close();
    expect(live.at(-1)).toMatchObject({ kind: "closed", isSealed: false });
    const { reader } = openPipeJournalReader(directory);
    expect(reader.identity().isSealed).toBe(false);
    expect(outputs(reader.after(0))).toEqual(["one\n"]);
  });
});

test("a reader that stopped halfway goes on where it was, though all it wants has moved to the disk", async () => {
  await inFolder((root) => {
    const { journal, close } = openPipeJournalFiles({
      directory: `${root}/journal`,
      segmentBytes: SEGMENT_BYTES,
    });
    journal.append(CATALOG);
    const before = sayMany(journal);
    const reading = journal.from(1)[Symbol.iterator]();
    const first = Array.from({ length: MANY / 2 }, () => reading.next().value).filter(
      (it) => it !== undefined,
    );
    const after = sayMany(journal, MANY);
    const rest = Array.from({ [Symbol.iterator]: () => reading });
    const all = [...first, ...rest];
    expect(outputs(all)).toEqual([...before, ...after]);
    expect(all.map((frame) => frame.seq)).toEqual(all.map((_, index) => index + 1));
    close();
  });
});

test("a reader whose place was deleted goes on with what is left, in order", async () => {
  await inFolder(async (root) => {
    const { journal, close } = openPipeJournalFiles({
      directory: `${root}/journal`,
      segmentBytes: SEGMENT_BYTES,
      keptBytes: async () => KEPT_BYTES,
    });
    journal.append(CATALOG);
    sayMany(journal);
    await Bun.sleep(0);
    const seen: number[] = [];
    let last = "";
    for (const frame of journal.from(1)) {
      if (seen.length === 0) {
        sayMany(journal, MANY);
        // The reader is between two frames while the old files go.
        await Bun.sleep(0);
      }
      seen.push(frame.seq);
      last = outputs([frame]).at(0) ?? last;
    }
    expect(seen).toEqual([...new Set(seen)].toSorted((left, right) => left - right));
    expect(last).toStartWith(`${2 * MANY - 1} `);
    close();
  });
});

test("a journal that lost its beginning is read whole from its disk too", async () => {
  await inFolder(async (root) => {
    const directory = `${root}/journal`;
    const opened = openPipeJournalFiles({
      directory,
      segmentBytes: SEGMENT_BYTES,
      keptBytes: async () => 2 * MANY * TEXT.length,
    });
    opened.journal.append(CATALOG);
    sayMany(opened.journal);
    sayMany(opened.journal, MANY);
    await Bun.sleep(0);
    const kept = opened.journal.after(0);
    opened.journal.seal(0);
    opened.close();
    expect(kept.length).toBeLessThan(2 * MANY);
    const { reader } = openPipeJournalReader(directory);
    // More than the recent frames, and all of what the files still have.
    expect(reader.after(0).slice(0, kept.length)).toEqual([...kept]);
    expect(kept[0]).toMatchObject({ kind: "catalog" });
  });
});

test("whoever loses the race for a new journal's folder leaves the winner's alone", async () => {
  await inFolder((root) => {
    const directory = `${root}/journal`;
    const first = openPipeJournalFiles({ directory });
    expect(() => openPipeJournalFiles({ directory })).toThrow("EEXIST");
    expect(say(first.journal, "still here\n")).toBe(true);
    expect(filesOf(directory)).toHaveLength(1);
    first.close();
  });
});

test("what the disk never took still reaches a reader that held on to it, in its place", async () => {
  await inFolder((root) => {
    let failure: typeof FULL | undefined;
    const { journal, close } = openPipeJournalFiles({
      directory: `${root}/journal`,
      isRequired: false,
      failAppend: () => failure,
    });
    say(journal, "kept\n");
    const range = new FrameRange(1);
    const reading = journal.subscribe(
      { kind: "after", cursorSeq: journal.identity().lastSeq },
      {
        onFrame: (frame: PipeStreamV2Frame): boolean => {
          range.add(frame, false);
          return true;
        },
      },
    );
    failure = FULL;
    const lost = sayMany(journal);
    reading.unsubscribe();
    failure = undefined;
    say(journal, "kept again\n");
    range.last = journal.identity().lastSeq;
    expect(outputs([...range.framesIn(journal)])).toEqual(["kept\n", ...lost, "kept again\n"]);
    close();
  });
});

test("a sequence that was given out is not given out again after a crash", async () => {
  await inFolder((root) => {
    const directory = `${root}/journal`;
    let failure: typeof FULL | undefined;
    const opened = openPipeJournalFiles({ directory, isRequired: false, failAppend: () => failure });
    say(opened.journal, "kept\n");
    failure = FULL;
    say(opened.journal, "seen by a reader, never saved\n");
    const { lastSeq } = opened.journal.identity();
    opened.journal.acknowledge("reader", lastSeq);
    opened.close();
    const again = openPipeJournalFiles({ directory, isExisting: true });
    again.journal.append({ kind: "gap", reason: "stream-incomplete", stream: "journal" });
    expect(again.journal.after(0).at(-1)?.seq).toBeGreaterThan(lastSeq);
    again.close();
  });
});

test("a line that is whole and unknown is never cut away, and one of an earlier version is read", async () => {
  await inFolder((root) => {
    const directory = `${root}/journal`;
    const opened = openPipeJournalFiles({ directory });
    say(opened.journal, "one\n");
    const { source, lastSeq } = opened.journal.identity();
    opened.close();
    const file = `${directory}/journal.ndjson`;
    const sampled = {
      kind: "process",
      event: "snapshot",
      pid: 1,
      parentPid: null,
      command: "demo",
      coverage: "sampled",
    };
    const earlier = { v: 2, source, child: 1, seq: lastSeq + 1, at: 1, ...sampled };
    appendFileSync(file, `${JSON.stringify(earlier)}\n`);
    const recovered = openPipeJournalFiles({ directory, isExisting: true });
    expect(recovered.recovery).toMatchObject({ truncatedBytes: 0, committedSeq: lastSeq + 1 });
    recovered.close();

    appendFileSync(file, `${JSON.stringify({ ...earlier, seq: lastSeq + 2, kind: "later" })}\n`);
    const whole = readFileSync(file, "utf8");
    expect(() => openPipeJournalFiles({ directory, isExisting: true })).toThrow(
      "no frame this seatd-pipe knows",
    );
    expect(readFileSync(file, "utf8")).toBe(whole);
  });
});
