import { expect, test } from "bun:test";
import {
  canAdmitPipeInput,
  INITIAL_JOURNAL_STATE,
  isSealedJournalState,
  transitionPipeJournal,
} from "./pipe-journal.machine.ts";
import type { PipeJournalEffect, PipeJournalInput, PipeJournalState } from "./pipe-journal.types.ts";

const ACTIVE_ONE: PipeJournalState = {
  kind: "active",
  openDescriptors: 1,
  consecutiveAppendFailures: 0,
  hasGap: false,
};
const DEGRADED_ONE: PipeJournalState = {
  kind: "degraded",
  openDescriptors: 1,
  consecutiveAppendFailures: 1,
  lastFailure: "EAGAIN",
  hasGap: true,
};
const UNHEALTHY_ONE: PipeJournalState = {
  kind: "unhealthy",
  openDescriptors: 1,
  reason: "ENOSPC",
  hasGap: true,
};
const SEALING_ONE: PipeJournalState = {
  kind: "sealing",
  openDescriptors: 1,
  isUnhealthy: false,
  hasGap: false,
  exitCode: 0,
};
const SEALING_ZERO: PipeJournalState = {
  kind: "sealing",
  openDescriptors: 0,
  isUnhealthy: false,
  hasGap: false,
  exitCode: 0,
};
const SEALING_UNHEALTHY_ZERO: PipeJournalState = {
  kind: "sealing",
  openDescriptors: 0,
  isUnhealthy: true,
  hasGap: true,
  exitCode: 1,
};
const SEALED: PipeJournalState = {
  kind: "sealed",
  exitCode: 0,
  hasGap: false,
  closedSeq: 5,
};
const CLOSED_UNSEALED: PipeJournalState = {
  kind: "closedUnsealed",
  exitCode: 1,
  reason: "closed after capture became unhealthy",
  hasGap: true,
  closedSeq: 6,
};

interface Row {
  readonly name: string;
  readonly from: PipeJournalState;
  readonly event: PipeJournalInput;
  readonly to: PipeJournalState;
  readonly effects: readonly PipeJournalEffect[];
}

const rows: readonly Row[] = [
  {
    name: "active opens a descriptor",
    from: INITIAL_JOURNAL_STATE,
    event: { kind: "descriptorOpened" },
    to: ACTIVE_ONE,
    effects: [],
  },
  {
    name: "active settles an open descriptor",
    from: ACTIVE_ONE,
    event: { kind: "descriptorSettled" },
    to: INITIAL_JOURNAL_STATE,
    effects: [],
  },
  {
    name: "active records a gap frame without losing health",
    from: ACTIVE_ONE,
    event: { kind: "frameCommitted", seq: 2, isGap: true },
    to: { ...ACTIVE_ONE, hasGap: true },
    effects: [],
  },
  {
    name: "active moves to degraded on a first transient append failure",
    from: ACTIVE_ONE,
    event: { kind: "appendFailed", reason: "EAGAIN", isPersistent: false },
    to: DEGRADED_ONE,
    effects: [{ kind: "recordGap", reason: "append-failed", detail: "EAGAIN" }],
  },
  {
    name: "active moves straight to unhealthy and stops input on a persistent append failure",
    from: ACTIVE_ONE,
    event: { kind: "appendFailed", reason: "ENOSPC", isPersistent: true },
    to: UNHEALTHY_ONE,
    effects: [
      { kind: "stopInputAdmission", reason: "ENOSPC" },
      { kind: "markPipeUnhealthy", reason: "ENOSPC" },
    ],
  },
  {
    name: "degraded recovers to active on a committed frame while remembering the gap",
    from: DEGRADED_ONE,
    event: { kind: "frameCommitted", seq: 3, isGap: false },
    to: { ...ACTIVE_ONE, hasGap: true },
    effects: [],
  },
  {
    name: "degraded stays degraded while passing append failures go on",
    from: DEGRADED_ONE,
    event: { kind: "appendFailed", reason: "ENOSPC", isPersistent: false },
    to: { ...DEGRADED_ONE, consecutiveAppendFailures: 2, lastFailure: "ENOSPC" },
    effects: [],
  },
  {
    name: "degraded moves to unhealthy on a persistent append failure",
    from: DEGRADED_ONE,
    event: { kind: "appendFailed", reason: "ENOSPC", isPersistent: true },
    to: UNHEALTHY_ONE,
    effects: [
      { kind: "stopInputAdmission", reason: "ENOSPC" },
      { kind: "markPipeUnhealthy", reason: "ENOSPC" },
    ],
  },
  {
    name: "unhealthy stays unhealthy even if a later frame commits",
    from: UNHEALTHY_ONE,
    event: { kind: "frameCommitted", seq: 4, isGap: false },
    to: UNHEALTHY_ONE,
    effects: [],
  },
  {
    name: "beginSeal with open descriptors waits before committing closed",
    from: ACTIVE_ONE,
    event: { kind: "beginSeal", exitCode: 0 },
    to: SEALING_ONE,
    effects: [{ kind: "stopInputAdmission", reason: "journal sealing" }],
  },
  {
    name: "beginSeal with zero open descriptors commits closed immediately",
    from: INITIAL_JOURNAL_STATE,
    event: { kind: "beginSeal", exitCode: 0 },
    to: SEALING_ZERO,
    effects: [
      { kind: "stopInputAdmission", reason: "journal sealing" },
      { kind: "commitClosed", exitCode: 0, isSealed: true },
    ],
  },
  {
    name: "settling the final descriptor while sealing triggers commitClosed",
    from: SEALING_ONE,
    event: { kind: "descriptorSettled" },
    to: SEALING_ZERO,
    effects: [{ kind: "commitClosed", exitCode: 0, isSealed: true }],
  },
  {
    name: "committing closed after all descriptors settled seals the journal",
    from: SEALING_ZERO,
    event: { kind: "closedCommitted", seq: 5, exitCode: 0, isSealed: true },
    to: SEALED,
    effects: [],
  },
  {
    name: "committing closed after an unhealthy capture ends closedUnsealed",
    from: SEALING_UNHEALTHY_ZERO,
    event: { kind: "closedCommitted", seq: 6, exitCode: 1, isSealed: false },
    to: CLOSED_UNSEALED,
    effects: [],
  },
  {
    name: "committing closed while descriptors remain open never seals the journal",
    from: SEALING_ONE,
    event: { kind: "closedCommitted", seq: 6, exitCode: 0, isSealed: true },
    to: {
      kind: "closedUnsealed",
      exitCode: 0,
      reason: "closed with unsettled descriptors",
      hasGap: true,
      closedSeq: 6,
    },
    effects: [],
  },
  {
    name: "append failure during sealing marks unhealthy and prevents sealing",
    from: SEALING_ONE,
    event: { kind: "appendFailed", reason: "EIO", isPersistent: true },
    to: { ...SEALING_ONE, isUnhealthy: true, hasGap: true },
    effects: [{ kind: "markPipeUnhealthy", reason: "EIO" }],
  },
];

const rejections: readonly { readonly from: PipeJournalState; readonly event: PipeJournalInput }[] = [
  { from: INITIAL_JOURNAL_STATE, event: { kind: "descriptorSettled" } },
  { from: INITIAL_JOURNAL_STATE, event: { kind: "closedCommitted", seq: 1, exitCode: 0, isSealed: true } },
  { from: DEGRADED_ONE, event: { kind: "closedCommitted", seq: 1, exitCode: 0, isSealed: true } },
  { from: UNHEALTHY_ONE, event: { kind: "closedCommitted", seq: 1, exitCode: 0, isSealed: false } },
  { from: SEALING_ONE, event: { kind: "descriptorOpened" } },
  { from: SEALING_ONE, event: { kind: "beginSeal", exitCode: 0 } },
  { from: SEALING_ZERO, event: { kind: "descriptorSettled" } },
  // Late and repeated events after sealed or closedUnsealed are rejected without mutating state.
  { from: SEALED, event: { kind: "frameCommitted", seq: 6, isGap: false } },
  { from: SEALED, event: { kind: "descriptorOpened" } },
  { from: SEALED, event: { kind: "descriptorSettled" } },
  { from: SEALED, event: { kind: "beginSeal", exitCode: 0 } },
  { from: SEALED, event: { kind: "closedCommitted", seq: 6, exitCode: 0, isSealed: true } },
  { from: CLOSED_UNSEALED, event: { kind: "frameCommitted", seq: 7, isGap: false } },
  { from: CLOSED_UNSEALED, event: { kind: "closedCommitted", seq: 7, exitCode: 0, isSealed: true } },
];

for (const row of rows) {
  test(`pipe journal machine: ${row.name}`, () => {
    expect(transitionPipeJournal(row.from, row.event)).toEqual({
      state: row.to,
      effects: row.effects,
    });
  });
}

for (const row of rejections) {
  test(`pipe journal machine: rejects ${row.event.kind} while ${row.from.kind}`, () => {
    expect(transitionPipeJournal(row.from, row.event)).toEqual({
      state: row.from,
      effects: [{ kind: "rejected", event: row.event.kind, state: row.from.kind }],
    });
  });
}

test("pipe journal machine: input admission is refused once unhealthy, sealing, or closed", () => {
  expect(canAdmitPipeInput(INITIAL_JOURNAL_STATE)).toBe(true);
  expect(canAdmitPipeInput(DEGRADED_ONE)).toBe(true);
  expect(canAdmitPipeInput(UNHEALTHY_ONE)).toBe(false);
  expect(canAdmitPipeInput(SEALING_ONE)).toBe(false);
  expect(canAdmitPipeInput(SEALED)).toBe(false);
  expect(canAdmitPipeInput(CLOSED_UNSEALED)).toBe(false);
  expect(isSealedJournalState(SEALED)).toBe(true);
  expect(isSealedJournalState(CLOSED_UNSEALED)).toBe(false);
});
