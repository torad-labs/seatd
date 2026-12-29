import { expect, test } from "bun:test";
import type { PipeStreamV2Frame } from "@seatd/protocol/pipe-stream.types";
import type { PipeJournal } from "./pipe-journal.port.ts";

const MANY_READERS = 24;
const PID = 5001;
const SEQ_TWO = 2;
const SEQ_THREE = 3;
const SEQ_FOUR = 4;
const SEQ_FIVE = 5;
const TIME_STEP = 10;
const TIME_T2 = 20;
const TIME_T3 = 30;
const TIME_T4 = 40;
const TIME_T5 = 50;
const TIME_T6 = 60;

interface JournalContractOpenOptions {
  readonly source?: string;
  failAppend?(): string | undefined;
}

interface JournalContractHarness {
  open(options?: JournalContractOpenOptions): { readonly journal: PipeJournal; dispose?(): void };
}

function seedFiveFrames(journal: PipeJournal): void {
  journal.descriptorOpened();
  journal.append(
    { kind: "catalog", catalogRev: 1, adapter: "raw", facts: {}, actions: {}, interfaces: ["process@1"] },
    { child: 0, at: TIME_STEP },
  );
  journal.append(
    { kind: "process", event: "started", pid: PID, parentPid: null, command: "demo", coverage: "complete" },
    { child: 1, at: TIME_T2 },
  );
  journal.append(
    {
      kind: "fact",
      catalogRev: 1,
      generation: 1,
      fact: "turn.opened",
      evidence: "protocol",
      entity: "turn-1",
      entityKind: "turn",
      status: "opened",
      payload: {},
    },
    { child: 1, at: TIME_T3 },
  );
  journal.append({ kind: "output", descriptor: "stdout", text: "hi\n" }, { child: 1, at: TIME_T4 });
  journal.append(
    {
      kind: "fact",
      catalogRev: 1,
      generation: 1,
      fact: "turn.ended",
      evidence: "protocol",
      entity: "turn-1",
      entityKind: "turn",
      status: "succeeded",
      payload: {},
    },
    { child: 1, at: TIME_T5 },
  );
}

function testReadsAndWatermarks(name: string, harness: JournalContractHarness): void {
  test(`PipeJournal (${name}): reads from a sequence on, snapshots, watermarks, and sealing`, () => {
    const opened = harness.open({ source: "src-contract-1" });
    try {
      const { journal } = opened;
      seedFiveFrames(journal);
      expect([...journal.from(SEQ_TWO)].map((frame) => frame.seq)).toEqual([
        SEQ_TWO,
        SEQ_THREE,
        SEQ_FOUR,
        SEQ_FIVE,
      ]);

      const snapshot = journal.snapshotAt(SEQ_THREE);
      expect(snapshot.atSeq).toBe(SEQ_THREE);
      expect(snapshot.turns.map((turn) => turn.id)).toEqual(["turn-1"]);
      expect(snapshot.processes.map((proc) => proc.pid)).toEqual([PID]);

      expect(journal.acknowledge("coordinator", SEQ_FOUR).ackSeq).toBe(SEQ_FOUR);
      expect(journal.snapshotAt().watermarks).toMatchObject({ coordinator: { ackSeq: SEQ_FOUR } });
      expect(journal.after(0).map((frame) => frame.seq)).toEqual([1, SEQ_TWO, SEQ_THREE, SEQ_FOUR, SEQ_FIVE]);

      journal.descriptorSettled();
      const sealed = journal.seal(0, { at: TIME_T6 });
      expect(sealed).toMatchObject({ ok: true, frame: { kind: "closed", code: 0, isSealed: true } });
      expect(journal.identity().isSealed).toBe(true);
      expect(journal.canAdmitInput()).toBe(false);
    } finally {
      opened.dispose?.();
    }
  });
}

function testManyReadersAndResume(name: string, harness: JournalContractHarness): void {
  test(`PipeJournal (${name}): >16 concurrent readers, and one that takes no more resumes by its cursor`, () => {
    const opened = harness.open({ source: "src-contract-2" });
    try {
      const { journal } = opened;
      const received: number[][] = [];
      const subs = Array.from({ length: MANY_READERS }, () => {
        const bucket: number[] = [];
        received.push(bucket);
        return journal.subscribe(0, { onFrame: (frame: PipeStreamV2Frame) => bucket.push(frame.seq) > 0 });
      });

      const offered: number[] = [];
      journal.subscribe(0, {
        onFrame: (frame: PipeStreamV2Frame): boolean => {
          offered.push(frame.seq);
          return frame.seq === 1;
        },
      });

      for (let step = 1; step <= SEQ_FOUR; step += 1) {
        expect(
          journal.append({ kind: "output", descriptor: "stdout", text: `line-${step}\n` }, { child: 1 }).ok,
        ).toBe(true);
      }
      expect(offered).toEqual([1, SEQ_TWO]);
      for (const bucket of received) {
        expect(bucket).toEqual([1, SEQ_TWO, SEQ_THREE, SEQ_FOUR]);
      }

      const resumed: number[] = [];
      subs.push(journal.subscribe(1, { onFrame: (frame: PipeStreamV2Frame) => resumed.push(frame.seq) > 0 }));
      expect(resumed).toEqual([SEQ_TWO, SEQ_THREE, SEQ_FOUR]);
      for (const sub of subs) {
        sub.unsubscribe();
      }
      journal.append({ kind: "output", descriptor: "stdout", text: "line-5\n" }, { child: 1 });
      expect(resumed).toEqual([SEQ_TWO, SEQ_THREE, SEQ_FOUR]);
    } finally {
      opened.dispose?.();
    }
  });
}

function testAppendFailure(name: string, harness: JournalContractHarness): void {
  test(`PipeJournal (${name}): a frame that cannot be written stops admission, and the journal ends unsealed`, () => {
    const reason = "ENOSPC: no space left on device";
    let isFull = false;
    const opened = harness.open({
      source: "src-contract-3",
      failAppend: () => {
        if (isFull) {
          return reason;
        }
      },
    });
    try {
      const { journal } = opened;
      expect(journal.canAdmitInput()).toBe(true);
      const append = (text: string): ReturnType<PipeJournal["append"]> =>
        journal.append({ kind: "output", descriptor: "stdout", text }, { child: 1 });
      expect(append("before\n").ok).toBe(true);
      isFull = true;
      expect(append("lost")).toEqual({ ok: false, reason });
      isFull = false;
      expect(journal.canAdmitInput()).toBe(false);
      expect(journal.health().kind).toBe("unhealthy");
      expect(journal.identity().health).toBe("unhealthy");
      expect(journal.seal(0)).toMatchObject({ ok: true, frame: { kind: "closed", isSealed: false } });
      expect(journal.after(0).map((frame) => frame.kind)).toEqual(["output", "closed"]);
      expect(journal.snapshotAt().hasGap).toBe(false);
    } finally {
      opened.dispose?.();
    }
  });
}

/** Shared behavioral contract suite verified identically against memory and durable file journals. */
function runPipeJournalContract(name: string, harness: JournalContractHarness): void {
  testReadsAndWatermarks(name, harness);
  testManyReadersAndResume(name, harness);
  test(`PipeJournal (${name}): a live reader sees each frame once, and a snapshot is as things were then`, () => {
    const opened = harness.open();
    try {
      const { journal } = opened;
      const seen: number[] = [];
      journal.subscribe(0, { onFrame: (frame: PipeStreamV2Frame) => seen.push(frame.seq) > 0 });
      const catalog = {
        kind: "catalog",
        catalogRev: 1,
        adapter: "raw",
        facts: {},
        actions: {},
        interfaces: [],
      } as const;
      journal.descriptorOpened();
      expect(journal.append({ kind: "closed", code: 0, isSealed: true }).ok).toBe(false);
      expect(journal.append(catalog).ok).toBe(true);
      expect(journal.append({ ...catalog, catalogRev: SEQ_TWO }).ok).toBe(true);
      expect(seen).toEqual([1, SEQ_TWO]);
      journal.descriptorSettled();
      expect(journal.seal(0).ok).toBe(true);
      expect(journal.snapshotAt(1)).toMatchObject({
        health: "active",
        identity: { catalogRev: 1, isSealed: false },
      });
    } finally {
      opened.dispose?.();
    }
  });
  testAppendFailure(name, harness);
}

export type { JournalContractHarness, JournalContractOpenOptions };
export { runPipeJournalContract };
