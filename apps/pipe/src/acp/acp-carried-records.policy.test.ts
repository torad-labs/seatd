import { expect, test } from "bun:test";
import fc from "fast-check";
import {
  type CarriedRowRecord,
  type FolderOwner,
  generationOf,
  isRecordableRow,
  isRowId,
  ownerOf,
  ownerTextOf,
  rowOf,
  rowTextOf,
} from "./acp-carried-records.policy.ts";
import { parseJsonRecordLine } from "./acp-json.policy.ts";

/*
 * The records a launch witness's folder keeps of what it is of and which rows it has, as text. A record of another
 * format, or one that is not whole, is no record: nothing is taken over, shown or stopped on what it seems to say.
 */

const HEX_BASE = 16;
const EPOCH_DIGITS = 32;
const HEX = fc.integer({ min: 0, max: HEX_BASE - 1 }).map((digit) => digit.toString(HEX_BASE));
const EPOCH = fc.string({ unit: HEX, minLength: EPOCH_DIGITS, maxLength: EPOCH_DIGITS });
/** One character more than a row's id may have. */
const TOO_LONG = 129;
const ORDINAL = fc.integer({ min: 1, max: 999_999_999 });
const ID = fc.stringMatching(/^[a-z0-9-]{1,40}$/u);
const SCOPE = fc.option(ID, { nil: undefined });
/** What a row is known by: a call's id, or the name `agy` gives the task a call made. */
const NAME = fc.oneof(
  ID,
  ID.map((conversation) => `${conversation}/task-7`),
);

const OWNER: fc.Arbitrary<FolderOwner> = fc.record({
  generation: fc.tuple(EPOCH, ORDINAL).map(([epoch, ordinal]) => generationOf(epoch, ordinal)),
  origin: fc.record({ pidDomain: SCOPE, bootId: SCOPE }),
  session: fc.record({
    id: SCOPE,
    launcher: fc.option(
      fc.record({
        pid: fc.integer({ min: 2, max: 4_194_304 }),
        start: fc.stringMatching(/^[1-9]\d{0,15}$/u),
      }),
      { nil: undefined },
    ),
  }),
});

const ROW: fc.Arbitrary<CarriedRowRecord> = fc.record({
  generation: fc.tuple(EPOCH, ORDINAL).map(([epoch, ordinal]) => generationOf(epoch, ordinal)),
  rowId: fc.stringMatching(/^acp-task-[a-f0-9-]{8,36}$/u),
  toolUseId: NAME,
  launchName: NAME,
  launch: fc.option(
    fc.oneof(fc.constant("conflict" as const), fc.constant("unnamed" as const), fc.uuid({ version: 4 })),
    { nil: undefined },
  ),
  taskType: fc.constant("local_bash"),
  isBackgrounded: fc.boolean(),
});

test("only a complete, current owner record round-trips its ids and nothing else", () => {
  expect(ownerOf(undefined)).toBeUndefined();
  expect(ownerOf("")).toBeUndefined();
  fc.assert(
    fc.property(OWNER, (owner) => {
      const text = ownerTextOf(owner);
      const record = parseJsonRecordLine(text.trim());
      expect<unknown>(record).toEqual({
        format: 2,
        generation: owner.generation,
        origin: { bootId: owner.origin.bootId ?? null, pidDomain: owner.origin.pidDomain ?? null },
        session: { id: owner.session.id ?? null, launcher: owner.session.launcher ?? null },
      });
      expect(ownerOf(text)).toEqual(owner);
      expect(ownerOf(text.slice(0, text.length / 2))).toBeUndefined();
      for (const patch of [
        { format: undefined },
        { origin: undefined },
        { session: undefined },
        // Format 1 named the folder's holder by pid.
        { format: 1 },
        { generation: "7" },
      ]) {
        expect(ownerOf(JSON.stringify({ ...record, ...patch })), Object.keys(patch).join()).toBeUndefined();
      }
    }),
  );
});

test("only an intact command row round-trips; it persists ids and state, never command text", () => {
  expect(rowOf(undefined)).toBeUndefined();
  fc.assert(
    fc.property(ROW, (row) => {
      const text = rowTextOf(row);
      const record = parseJsonRecordLine(text.trim());
      expect(record).toEqual({ format: 2, ...row, launch: row.launch ?? "pending" });
      expect(rowOf(text)).toEqual(row);
      expect(isRecordableRow(row)).toBe(true);
      expect(rowOf(text.slice(0, text.length / 2))).toBeUndefined();
      for (const patch of [
        { format: 0 },
        { generation: "1" },
        { taskType: "local_agent" },
        { rowId: "../owner" },
        { toolUseId: "sleep 600; echo done" },
        { launchName: "rm -rf /" },
        { launch: "call-a" },
        { launch: "sleep 600" },
        { launch: null },
        { isBackgrounded: "yes" },
        { invocation: 1 },
        { task: 7 },
        { ofCall: 3 },
      ]) {
        expect(rowOf(JSON.stringify({ ...record, ...patch })), JSON.stringify(patch)).toBeUndefined();
      }
    }),
  );
});

const TOKEN = "0a1b2c3d-0000-4000-8000-00000000000a";

/** A row as its connection records it, apart from which invocation it is of. */
const WAITING_ROW: CarriedRowRecord = {
  generation: generationOf("0".repeat(EPOCH_DIGITS), 1),
  rowId: "acp-task-00000000-0000-4000-8000-000000000001",
  toolUseId: "call-a",
  launchName: "call-a",
  launch: undefined,
  taskType: "local_bash",
  isBackgrounded: true,
};

test("pending, unnamed, disputed and bound launches preserve optional task, call and invocation ids independently", () => {
  const task = "conversation-1/task-3";
  for (const [said, launch] of [
    ["pending", undefined],
    ["unnamed", "unnamed"],
    ["conflict", "conflict"],
    [TOKEN, TOKEN],
  ] as const) {
    for (const extra of [
      {},
      { invocation: "call-a#1" },
      { invocation: "call-a#27" },
      { invocation: `${task}#2` },
      { task },
      { task, invocation: "call-a#1" },
      { ofCall: "call-a" },
      { task, ofCall: "call-a" },
    ]) {
      const row = { ...WAITING_ROW, launch, ...extra };
      const label = `${said} ${JSON.stringify(extra)}`;
      const text = rowTextOf(row);
      expect(isRecordableRow(row), label).toBe(true);
      expect(parseJsonRecordLine(text.trim()), label).toStrictEqual({ format: 2, ...row, launch: said });
      expect(rowOf(text), label).toStrictEqual(row);
    }
  }
});

const INVALID_NAMES = ["sleep 600", "", "a b", "call;a", "conv/task-x", "../task-1"];

test("unsafe ids are refused both before recording and when reading an altered record", () => {
  const named = { ...WAITING_ROW, launchName: "conversation-1/task-3" };
  expect(isRecordableRow(named)).toBe(true);
  const invalidInvocations = [
    "call-a",
    "call-a#0",
    "call-a#",
    "#1",
    "sleep 600#1",
    "call;a#1",
    "../task-1#1",
    "call-a#1#x",
  ];
  const invalidIds = ["../owner", "a/b", "", "a b", "x".repeat(TOO_LONG), "row.json"];
  for (const id of invalidIds) {
    expect(isRowId(id), JSON.stringify(id)).toBe(false);
  }
  for (const [base, field, invalid] of [
    [WAITING_ROW, "rowId", invalidIds],
    [WAITING_ROW, "invocation", invalidInvocations],
    [WAITING_ROW, "task", INVALID_NAMES],
    [WAITING_ROW, "ofCall", INVALID_NAMES],
    [WAITING_ROW, "toolUseId", INVALID_NAMES],
    [WAITING_ROW, "launchName", INVALID_NAMES],
    [named, "launch", INVALID_NAMES],
  ] as const) {
    const record = parseJsonRecordLine(rowTextOf(base).trim());
    for (const value of invalid) {
      const label = `${field}=${JSON.stringify(value)}`;
      expect(isRecordableRow({ ...base, [field]: value }), label).toBe(false);
      expect(rowOf(`${JSON.stringify({ ...record, [field]: value })}\n`), label).toBeUndefined();
    }
  }
});

test("a generation is its translator's own random name and the count of its connections, so no two translators share one", () => {
  fc.assert(
    fc.property(EPOCH, EPOCH, ORDINAL, (one, other, ordinal) => {
      fc.pre(one !== other);
      expect(generationOf(one, ordinal)).not.toBe(generationOf(other, ordinal));
      expect(generationOf(one, ordinal)).not.toBe(generationOf(one, ordinal + 1));
    }),
  );
});
