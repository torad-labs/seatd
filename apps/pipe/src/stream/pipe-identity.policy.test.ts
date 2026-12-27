import { expect, test } from "bun:test";
import {
  advanceConsumerWatermark,
  applyIdentityPatch,
  createIdentityMapping,
  isJournalHealthKind,
} from "./pipe-identity.policy.ts";
import type { PipeJournalState } from "./pipe-journal.types.ts";

const START_AT = 100;
const UPDATE_AT = 200;
const ACK_AT_1 = 210;
const ACK_AT_2 = 220;
const ACK_AT_3 = 230;
const REGRESS_AT = 300;
const DRIVER_GEN = 3;
const CATALOG_REV = 4;
const LAST_SEQ = 12;
const FIRST_ACK = 10;
const STALE_ACK = 4;
const OVER_ACK = 99;
const SMALL_SEQ = 5;

const SEALED: PipeJournalState = {
  kind: "sealed",
  exitCode: 0,
  hasGap: false,
  closedSeq: SMALL_SEQ,
};

test("identity mapping and consumer watermarks advance monotonically", () => {
  const start = createIdentityMapping({ source: "src-1", seat: "s1", episode: "ep-1", at: START_AT });
  const updated = applyIdentityPatch(
    start,
    { child: 2, driverGeneration: DRIVER_GEN, catalogRev: CATALOG_REV },
    { state: SEALED, lastSeq: LAST_SEQ, at: UPDATE_AT },
  );
  expect(updated).toEqual({
    v: 2,
    source: "src-1",
    child: 2,
    driverGeneration: DRIVER_GEN,
    seat: "s1",
    episode: "ep-1",
    catalogRev: CATALOG_REV,
    health: "sealed",
    isSealed: true,
    lastSeq: LAST_SEQ,
    updatedAt: UPDATE_AT,
  });
  const regression = applyIdentityPatch(
    updated,
    { child: 1, catalogRev: 1 },
    { state: SEALED, lastSeq: SMALL_SEQ, at: REGRESS_AT },
  );
  expect(regression.child).toBe(2);
  expect(regression.catalogRev).toBe(CATALOG_REV);
  expect(regression.lastSeq).toBe(LAST_SEQ);

  const firstAck = advanceConsumerWatermark(undefined, {
    consumer: "coordinator",
    ackSeq: FIRST_ACK,
    committedSeq: LAST_SEQ,
    at: ACK_AT_1,
  });
  expect(firstAck).toEqual({ consumer: "coordinator", ackSeq: FIRST_ACK, updatedAt: ACK_AT_1 });
  const staleAck = advanceConsumerWatermark(firstAck, {
    consumer: "coordinator",
    ackSeq: STALE_ACK,
    committedSeq: LAST_SEQ,
    at: ACK_AT_2,
  });
  expect(staleAck.ackSeq).toBe(FIRST_ACK);
  const overAck = advanceConsumerWatermark(firstAck, {
    consumer: "coordinator",
    ackSeq: OVER_ACK,
    committedSeq: LAST_SEQ,
    at: ACK_AT_3,
  });
  expect(overAck.ackSeq).toBe(LAST_SEQ);
  expect(isJournalHealthKind("sealed")).toBe(true);
  expect(isJournalHealthKind("unknown")).toBe(false);
});
