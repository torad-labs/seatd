import { expect, test } from "bun:test";
import { canAdmitPipeInput, INITIAL_JOURNAL_STATE, transitionPipeJournal } from "./pipe-journal.machine.ts";
import type { PipeJournalEffect, PipeJournalInput, PipeJournalState } from "./pipe-journal.types.ts";

const ACTIVE_ONE: PipeJournalState = { kind: "active", openDescriptors: 1, hasGap: false };
const DEGRADED_ONE: PipeJournalState = { kind: "degraded", openDescriptors: 1, hasGap: true };
const UNHEALTHY_ONE: PipeJournalState = { kind: "unhealthy", openDescriptors: 1, hasGap: true };
const SEALING_ONE: PipeJournalState = {
  kind: "sealing",
  openDescriptors: 1,
  isUnhealthy: false,
  hasGap: false,
};
const SEALING_ZERO: PipeJournalState = {
  kind: "sealing",
  openDescriptors: 0,
  isUnhealthy: false,
  hasGap: false,
};
const SEALING_UNHEALTHY_ZERO: PipeJournalState = {
  kind: "sealing",
  openDescriptors: 0,
  isUnhealthy: true,
  hasGap: true,
};
const SEALED: PipeJournalState = { kind: "sealed", hasGap: false };
const CLOSED_UNSEALED: PipeJournalState = { kind: "closedUnsealed", hasGap: true };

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
    event: { kind: "frameCommitted", isGap: true },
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
    effects: [{ kind: "markPipeUnhealthy", reason: "ENOSPC" }],
  },
  {
    name: "degraded recovers to active on a committed frame while remembering the gap",
    from: DEGRADED_ONE,
    event: { kind: "frameCommitted", isGap: false },
    to: { ...ACTIVE_ONE, hasGap: true },
    effects: [],
  },
  {
    name: "degraded stays degraded while passing append failures go on",
    from: DEGRADED_ONE,
    event: { kind: "appendFailed", reason: "ENOSPC", isPersistent: false },
    to: DEGRADED_ONE,
    effects: [],
  },
  {
    name: "degraded moves to unhealthy on a persistent append failure",
    from: DEGRADED_ONE,
    event: { kind: "appendFailed", reason: "ENOSPC", isPersistent: true },
    to: UNHEALTHY_ONE,
    effects: [{ kind: "markPipeUnhealthy", reason: "ENOSPC" }],
  },
  {
    name: "unhealthy stays unhealthy even if a later frame commits",
    from: UNHEALTHY_ONE,
    event: { kind: "frameCommitted", isGap: false },
    to: UNHEALTHY_ONE,
    effects: [],
  },
  {
    name: "beginSeal keeps count of the descriptors still open",
    from: ACTIVE_ONE,
    event: { kind: "beginSeal" },
    to: SEALING_ONE,
    effects: [],
  },
  {
    name: "beginSeal with no open descriptor is ready to close",
    from: INITIAL_JOURNAL_STATE,
    event: { kind: "beginSeal" },
    to: SEALING_ZERO,
    effects: [],
  },
  {
    name: "settling the final descriptor while sealing makes it ready to close",
    from: SEALING_ONE,
    event: { kind: "descriptorSettled" },
    to: SEALING_ZERO,
    effects: [],
  },
  {
    name: "committing closed after all descriptors settled seals the journal",
    from: SEALING_ZERO,
    event: { kind: "closedCommitted", isSealed: true },
    to: SEALED,
    effects: [],
  },
  {
    name: "committing closed after an unhealthy capture ends closedUnsealed",
    from: SEALING_UNHEALTHY_ZERO,
    event: { kind: "closedCommitted", isSealed: false },
    to: CLOSED_UNSEALED,
    effects: [],
  },
  {
    name: "committing closed while descriptors remain open never seals the journal",
    from: SEALING_ONE,
    event: { kind: "closedCommitted", isSealed: true },
    to: CLOSED_UNSEALED,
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
  { from: INITIAL_JOURNAL_STATE, event: { kind: "closedCommitted", isSealed: true } },
  { from: DEGRADED_ONE, event: { kind: "closedCommitted", isSealed: true } },
  { from: UNHEALTHY_ONE, event: { kind: "closedCommitted", isSealed: false } },
  { from: SEALING_ONE, event: { kind: "descriptorOpened" } },
  { from: SEALING_ONE, event: { kind: "beginSeal" } },
  { from: SEALING_ZERO, event: { kind: "descriptorSettled" } },
  // Late and repeated events after sealed or closedUnsealed are rejected without mutating state.
  { from: SEALED, event: { kind: "frameCommitted", isGap: false } },
  { from: SEALED, event: { kind: "descriptorOpened" } },
  { from: SEALED, event: { kind: "descriptorSettled" } },
  { from: SEALED, event: { kind: "beginSeal" } },
  { from: SEALED, event: { kind: "closedCommitted", isSealed: true } },
  { from: CLOSED_UNSEALED, event: { kind: "frameCommitted", isGap: false } },
  { from: CLOSED_UNSEALED, event: { kind: "closedCommitted", isSealed: true } },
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
});
