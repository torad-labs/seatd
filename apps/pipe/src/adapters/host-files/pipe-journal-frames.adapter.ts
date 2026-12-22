import { closeSync, fstatSync, readdirSync, unlinkSync } from "node:fs";
import {
  FIRST_SEGMENT,
  type JournalSegment,
  journalSegmentsOf,
  nextSegment,
  segmentAt,
} from "@seatd/protocol/pipe-journal-segments";
import { followsSequence } from "@seatd/protocol/pipe-stream-v2";
import type { PipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2.types";
import {
  applyFrameToSnapshot,
  emptySnapshotState,
  type SnapshotAccumulator,
} from "../../stream-v2/pipe-snapshot.policy.ts";
import { createOwnedSync, openOwnedSync } from "./append-file.adapter.ts";
import { framesOfFile, hasLineAfter } from "./pipe-journal-lines.adapter.ts";
import { openPrivateReadSync } from "./private-record.adapter.ts";

/*
 * The frames of one journal directory. They live in its files and are read back from there, so a pipe that runs for
 * days costs the memory of its marks, its open turns and tasks, and a short tail of recent frames.
 */

/** How far apart the marks are: the most that is read again to find a frame. */
const MARK_BYTES = 262_144;
/** Recent frames kept for readers that are only a moment behind. */
const RECENT_BYTES = 1_048_576;

interface Mark {
  readonly seq: number;
  readonly offset: number;
}

interface RecentFrame {
  readonly frame: PipeStreamV2Frame;
  readonly byteLength: number;
}

interface ScannedJournal {
  /** Where the last whole frame ends, as a cursor over every file. */
  readonly validBytes: number;
  /** Bytes of the last file after its last whole frame. */
  readonly truncatedBytes: number;
  /** Whether those bytes hold a whole line that is no frame this version knows, and not just an unfinished one. */
  readonly hasUnknownLine: boolean;
}

function sizeOf(path: string): number {
  const fd = openPrivateReadSync(path);
  try {
    return fstatSync(fd).size;
  } finally {
    closeSync(fd);
  }
}

class JournalFrames {
  readonly directory: string;
  /** What is open as of the last frame. */
  readonly tip: SnapshotAccumulator = emptySnapshotState();
  source: string | undefined;
  last: PipeStreamV2Frame | undefined;
  readonly #segments: JournalSegment[] = [];
  #marks: Mark[] = [];
  readonly #recent: RecentFrame[] = [];
  #recentBytes = 0;
  #end = 0;
  #published = 0;

  constructor(directory: string) {
    this.directory = directory;
  }

  get lastSeq(): number {
    return Math.max(this.last?.seq ?? 0, this.#published);
  }

  /** Goes on after a sequence that was published once. The next frame has to be a gap when it is past the last kept. */
  resumeAfter(seq: number): void {
    this.#published = Math.max(this.#published, seq);
  }

  /** Where the next frame goes, over every file there ever was. */
  get end(): number {
    return this.#end;
  }

  get firstSeq(): number {
    return this.#segments[0]?.firstSeq ?? 1;
  }

  /** Bytes still on disk. */
  get keptBytes(): number {
    return this.#end - (this.#segments[0]?.base ?? 0);
  }

  get activeBytes(): number {
    return this.#end - (this.#segments.at(-1)?.base ?? 0);
  }

  #pathOf(segment: JournalSegment): string {
    return `${this.directory}/${segment.name}`;
  }

  /** Makes the first file of a new journal. */
  begin(flags: number): number {
    this.#segments.push(FIRST_SEGMENT);
    return createOwnedSync(this.#pathOf(FIRST_SEGMENT), flags);
  }

  #mustFollow(frame: PipeStreamV2Frame, segment: JournalSegment): void {
    const expected = this.last?.seq ?? segment.firstSeq - 1;
    if (
      (this.source !== undefined && frame.source !== this.source) ||
      !followsSequence(frame, expected) ||
      this.last?.kind === "closed"
    ) {
      throw new Error("journal source, sequence or closure conflict");
    }
  }

  /** Reads every kept frame once, checks that they are one journal's, and marks where they are. */
  scan(): ScannedJournal {
    this.#segments.push(...journalSegmentsOf(readdirSync(this.directory)));
    // Earlier files may be gone, and cursors count them still.
    this.#end = this.#segments[0]?.base ?? 0;
    for (const [index, segment] of this.#segments.entries()) {
      const path = this.#pathOf(segment);
      for (const { frame, end } of framesOfFile(path, 0)) {
        this.#mustFollow(frame, segment);
        this.committed(frame, segment.base + end - this.#end);
      }
      const total = sizeOf(path);
      const next = this.#segments[index + 1];
      if (next !== undefined && (next.base !== this.#end || segment.base + total !== next.base)) {
        throw new Error("journal files do not follow each other");
      }
      if (next === undefined) {
        return {
          validBytes: this.#end,
          truncatedBytes: segment.base + total - this.#end,
          hasUnknownLine: hasLineAfter(path, this.#end - segment.base),
        };
      }
    }
    return { validBytes: 0, truncatedBytes: 0, hasUnknownLine: false };
  }

  /** The file to write to, opened again after `scan`. */
  reopen(flags: number): number {
    const active = this.#segments.at(-1);
    if (active === undefined) {
      throw new Error("the journal has no file");
    }
    return openOwnedSync(this.#pathOf(active), flags);
  }

  /** A frame's bytes are in the active file. */
  committed(frame: PipeStreamV2Frame, byteLength: number): void {
    const mark = this.#marks.at(-1);
    if (mark === undefined || this.#end - mark.offset >= MARK_BYTES || this.activeBytes === 0) {
      this.#marks.push({ seq: frame.seq, offset: this.#end });
    }
    this.#end += byteLength;
    this.seen(frame, byteLength);
  }

  /** A frame that was published. Without `committed` before it, only the live tail has it. */
  seen(frame: PipeStreamV2Frame, byteLength: number): void {
    this.source ??= frame.source;
    this.last = frame;
    applyFrameToSnapshot(this.tip, frame);
    this.#recent.push({ frame, byteLength });
    this.#recentBytes += byteLength;
    while (this.#recentBytes > RECENT_BYTES && this.#recent.length > 1) {
      this.#recentBytes -= this.#recent.shift()?.byteLength ?? 0;
    }
  }

  /** Starts the next file. The caller closes the one before it. */
  roll(flags: number): number {
    const segment = nextSegment(this.lastSeq + 1, this.#end);
    const fd = createOwnedSync(this.#pathOf(segment), flags);
    this.#segments.push(segment);
    return fd;
  }

  /** Deletes the oldest files until at most `bytes` are kept. The active file and the one before it always stay. */
  trim(bytes: number): void {
    for (
      let [oldest, next, later] = this.#segments;
      oldest !== undefined && next !== undefined && later !== undefined && this.keptBytes > bytes;
      [oldest, next, later] = this.#segments
    ) {
      unlinkSync(this.#pathOf(oldest));
      this.#segments.shift();
      const { base } = next;
      this.#marks = this.#marks.filter((mark) => mark.offset >= base);
    }
  }

  /**
   * Kept frames from a sequence on, oldest first. Reads the disk only for what the recent tail no longer has. Frames
   * are added, dropped from the tail and trimmed from the disk while a reader is between two of them, so where the
   * next one is gets decided each time.
   */
  *from(seq: number): Generator<PipeStreamV2Frame, void> {
    let next = Math.max(seq, 1);
    for (;;) {
      const [oldest] = this.#recent;
      if (oldest === undefined) {
        return;
      }
      const wanted = next;
      if (wanted < oldest.frame.seq) {
        for (const frame of this.#storedBeforeRecent(wanted)) {
          next = frame.seq + 1;
          yield frame;
        }
        if (next === wanted) {
          // The disk does not have it either, so it is lost, and a gap after it says so.
          next = oldest.frame.seq;
        }
      } else {
        const found = this.#recentAt(wanted);
        if (found === undefined) {
          return;
        }
        next = found.seq + 1;
        yield found;
      }
    }
  }

  /** Stored frames from a sequence on, up to where the recent tail begins by the time each one is read. */
  *#storedBeforeRecent(seq: number): Generator<PipeStreamV2Frame, void> {
    for (const frame of this.#stored(seq)) {
      if (frame.seq >= (this.#recent[0]?.frame.seq ?? frame.seq)) {
        return;
      }
      yield frame;
    }
  }

  /** The first recent frame at or after a sequence. The tail is contiguous but for a gap that jumps ahead. */
  #recentAt(seq: number): PipeStreamV2Frame | undefined {
    const first = this.#recent[0]?.frame.seq ?? seq;
    let at = Math.min(Math.max(0, seq - first), this.#recent.length);
    while (at > 0 && (this.#recent[at - 1]?.frame.seq ?? 0) >= seq) {
      at -= 1;
    }
    return this.#recent[at]?.frame;
  }

  *#stored(seq: number): Generator<PipeStreamV2Frame, void> {
    const mark = this.#marks.findLast((entry) => entry.seq <= seq) ?? this.#marks[0];
    if (mark === undefined) {
      return;
    }
    let segment = segmentAt(this.#segments, mark.offset);
    let start = mark.offset - (segment?.base ?? 0);
    while (segment !== undefined) {
      const { base } = segment;
      for (const { frame } of framesOfFile(this.#pathOf(segment), start)) {
        if (frame.seq >= seq) {
          yield frame;
        }
      }
      // By now the file after it may be another than when reading began: the oldest may have gone.
      segment = this.#segments.find((later) => later.base > base);
      start = 0;
    }
  }

  range(fromSeq: number, toSeq: number): readonly PipeStreamV2Frame[] {
    const frames: PipeStreamV2Frame[] = [];
    if (fromSeq < 1 || toSeq < fromSeq) {
      return frames;
    }
    for (const frame of this.from(fromSeq)) {
      if (frame.seq > toSeq) {
        break;
      }
      frames.push(frame);
    }
    return frames;
  }

  after(cursorSeq: number, limit = Number.POSITIVE_INFINITY): readonly PipeStreamV2Frame[] {
    const frames: PipeStreamV2Frame[] = [];
    if (limit <= 0) {
      return frames;
    }
    for (const frame of this.from(Math.max(0, cursorSeq) + 1)) {
      frames.push(frame);
      if (frames.length >= limit) {
        break;
      }
    }
    return frames;
  }
}

export type { ScannedJournal };
export { JournalFrames };
