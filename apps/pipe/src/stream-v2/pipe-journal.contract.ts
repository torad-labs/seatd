import { expect, test } from "bun:test";
import type { PipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2.types";
import type { PipeJournal } from "./pipe-journal.port.ts";
import type { PipeStreamSnapshot } from "./pipe-journal.types.ts";

const MANY_READERS = 24;
const PID = 5001;
const SMALL_PENDING_FRAMES = 2;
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
const TIME_T7 = 70;

interface JournalContractOpenOptions {
  readonly source?: string;
  failAppend?(): { readonly reason: string; readonly isPersistent: boolean } | undefined;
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
  test(`PipeJournal (${name}): range, after, snapshot, watermarks, and sealing`, () => {
    const opened = harness.open({ source: "src-contract-1" });
    try {
      const { journal } = opened;
      seedFiveFrames(journal);
      expect(journal.range(SEQ_TWO, SEQ_FOUR).map((frame) => frame.seq)).toEqual([
        SEQ_TWO,
        SEQ_THREE,
        SEQ_FOUR,
      ]);

      let capturedSnapshot: PipeStreamSnapshot | undefined;
      const tail: PipeStreamV2Frame[] = [];
      const sub = journal.subscribe(
        { kind: "snapshot", seq: SEQ_THREE },
        {
          onSnapshot: (snap: PipeStreamSnapshot): void => {
            capturedSnapshot = snap;
          },
          onFrame: (frame: PipeStreamV2Frame): boolean => {
            tail.push(frame);
            return true;
          },
        },
      );
      expect(capturedSnapshot?.atSeq).toBe(SEQ_THREE);
      expect(capturedSnapshot?.turns.map((turn) => turn.id)).toEqual(["turn-1"]);
      expect(capturedSnapshot?.processes.map((proc) => proc.pid)).toEqual([PID]);
      expect(tail.map((frame) => frame.seq)).toEqual([SEQ_FOUR, SEQ_FIVE]);
      sub.unsubscribe();

      const ack = journal.acknowledge("coordinator", SEQ_FOUR, { at: TIME_T6 });
      expect(ack.ackSeq).toBe(SEQ_FOUR);
      expect(journal.watermarkOf("coordinator")?.ackSeq).toBe(SEQ_FOUR);
      expect(journal.range(1, SEQ_FIVE).map((frame) => frame.seq)).toEqual([
        1,
        SEQ_TWO,
        SEQ_THREE,
        SEQ_FOUR,
        SEQ_FIVE,
      ]);

      journal.descriptorSettled();
      const sealed = journal.seal(0, { at: TIME_T7 });
      expect(sealed).toMatchObject({ ok: true, frame: { kind: "closed", code: 0, isSealed: true } });
      expect(journal.identity().isSealed).toBe(true);
      expect(journal.canAdmitInput()).toBe(false);
    } finally {
      opened.dispose?.();
    }
  });
}

function testManyReadersAndSlowCutoff(name: string, harness: JournalContractHarness): void {
  test(`PipeJournal (${name}): >16 concurrent readers and slow reader cut-off + cursor resume`, () => {
    const opened = harness.open({ source: "src-contract-2" });
    try {
      const { journal } = opened;
      const received: PipeStreamV2Frame[][] = [];
      const subs = Array.from({ length: MANY_READERS }, () => {
        const bucket: PipeStreamV2Frame[] = [];
        received.push(bucket);
        return journal.subscribe(
          { kind: "after", cursorSeq: 0 },
          {
            onFrame: (frame: PipeStreamV2Frame): boolean => {
              bucket.push(frame);
              return true;
            },
          },
        );
      });
      expect(journal.subscriberCount()).toBe(MANY_READERS);

      const slowSeen: PipeStreamV2Frame[] = [];
      let cutOffCursor: number | undefined;
      journal.subscribe(
        { kind: "after", cursorSeq: 0, maxPendingFrames: SMALL_PENDING_FRAMES },
        {
          onFrame: (frame: PipeStreamV2Frame): boolean => {
            if (frame.seq === 1) {
              slowSeen.push(frame);
              return true;
            }
            return false;
          },
          onCutOff: (_reason: string, lastDeliveredSeq: number): void => {
            cutOffCursor = lastDeliveredSeq;
          },
        },
      );

      for (let step = 1; step <= SEQ_FOUR; step += 1) {
        expect(
          journal.append({ kind: "output", descriptor: "stdout", text: `line-${step}\n` }, { child: 1 }).ok,
        ).toBe(true);
      }
      expect(cutOffCursor).toBe(1);
      expect(journal.subscriberCount()).toBe(MANY_READERS);
      for (const bucket of received) {
        expect(bucket.map((frame) => frame.seq)).toEqual([1, SEQ_TWO, SEQ_THREE, SEQ_FOUR]);
      }

      const resumed: PipeStreamV2Frame[] = [];
      const resumedSub = journal.subscribe(
        { kind: "after", cursorSeq: cutOffCursor ?? 0 },
        {
          onFrame: (frame: PipeStreamV2Frame): boolean => {
            resumed.push(frame);
            return true;
          },
        },
      );
      expect([...slowSeen, ...resumed].map((frame) => frame.seq)).toEqual([1, SEQ_TWO, SEQ_THREE, SEQ_FOUR]);
      resumedSub.unsubscribe();
      for (const sub of subs) {
        sub.unsubscribe();
      }
    } finally {
      opened.dispose?.();
    }
  });
}

function testAppendFailures(name: string, harness: JournalContractHarness): void {
  test(`PipeJournal (${name}): only persistent append failures stop admission; transient loss leaves a gap`, () => {
    for (const [cause, isPersistent, reason] of [
      ["disk full", true, "ENOSPC: no space left on device"],
      ["busy", false, "disk busy"],
    ] as const) {
      let failing = false;
      const opened = harness.open({
        source: "src-contract-3",
        failAppend: () => {
          if (failing) {
            return { reason, isPersistent };
          }
        },
      });
      try {
        const { journal } = opened;
        expect(journal.canAdmitInput(), cause).toBe(true);
        const append = (text: string): ReturnType<PipeJournal["append"]> =>
          journal.append({ kind: "output", descriptor: "stdout", text }, { child: 1 });
        if (isPersistent && !append("before\n").ok) {
          throw new Error("failed before fault injection");
        }
        failing = true;
        expect(append("lost"), cause).toEqual({ ok: false, reason });
        failing = false;
        expect(journal.canAdmitInput(), cause).toBe(!isPersistent);
        expect(journal.health().kind === "unhealthy", cause).toBe(isPersistent);
        expect(journal.identity().health === "unhealthy", cause).toBe(isPersistent);
        expect(journal.seal(0), cause).toMatchObject({
          ok: true,
          frame: { kind: "closed", isSealed: !isPersistent },
        });
        const kinds = journal.after(0).map((frame) => frame.kind);
        const expected: PipeStreamV2Frame["kind"][] = [];
        if (isPersistent) {
          expected.push("output");
        } else {
          expected.push("gap");
        }
        expect(kinds, cause).toEqual([...expected, "closed"]);
        expect(journal.snapshotAt().hasGap, cause).toBe(!isPersistent);
      } finally {
        opened.dispose?.();
      }
    }
  });
}

/** Shared behavioral contract suite verified identically against memory and durable file journals. */
function runPipeJournalContract(name: string, harness: JournalContractHarness): void {
  testReadsAndWatermarks(name, harness);
  testManyReadersAndSlowCutoff(name, harness);
  test(`PipeJournal (${name}): historical snapshots and stalled readers stay at a contiguous prefix`, () => {
    const opened = harness.open();
    try {
      const { journal } = opened;
      const seen: number[] = [];
      const blocked = new Set([1]);
      const sub = journal.subscribe(
        { kind: "after", cursorSeq: 0 },
        {
          onFrame(frame: PipeStreamV2Frame): boolean {
            if (blocked.has(frame.seq)) {
              return false;
            }
            seen.push(frame.seq);
            return true;
          },
        },
      );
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
      expect(sub.lastDeliveredSeq).toBe(0);
      blocked.clear();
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
  testAppendFailures(name, harness);
}

export type { JournalContractHarness, JournalContractOpenOptions };
export { runPipeJournalContract };
