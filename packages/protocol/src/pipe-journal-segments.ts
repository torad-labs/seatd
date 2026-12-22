/*
 * A journal directory holds its frames in one or more files, in order. The first is `journal.ndjson`. A later one is
 * named for the sequence of its first frame and for the bytes that came before it, so a byte cursor stays valid when
 * the oldest files are deleted. Only the last file is written to.
 */

interface JournalSegment {
  readonly name: string;
  readonly firstSeq: number;
  /** The bytes of every earlier file, deleted ones included. */
  readonly base: number;
}

const FIRST_SEGMENT: JournalSegment = { name: "journal.ndjson", firstSeq: 1, base: 0 };
const LATER_SEGMENT = /^journal-(?<firstSeq>[1-9]\d*)-(?<base>[1-9]\d*)\.ndjson$/u;

function nextSegment(firstSeq: number, base: number): JournalSegment {
  return { name: `journal-${firstSeq}-${base}.ndjson`, firstSeq, base };
}

/** The journal files among a directory's names, oldest first. */
function journalSegmentsOf(names: readonly string[]): JournalSegment[] {
  const segments: JournalSegment[] = [];
  for (const name of names) {
    const groups = LATER_SEGMENT.exec(name)?.groups;
    if (name === FIRST_SEGMENT.name) {
      segments.push(FIRST_SEGMENT);
    } else if (groups !== undefined) {
      segments.push({ name, firstSeq: Number(groups.firstSeq), base: Number(groups.base) });
    }
  }
  return segments.sort((left, right) => left.base - right.base);
}

/** The file a byte cursor reads from. A cursor at the end of one file reads from the start of the next. */
function segmentAt(segments: readonly JournalSegment[], offset: number): JournalSegment | undefined {
  return segments.findLast((segment) => segment.base <= offset);
}

export type { JournalSegment };
export { FIRST_SEGMENT, journalSegmentsOf, nextSegment, segmentAt };
