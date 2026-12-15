import { expect, test } from "bun:test";
import fc from "fast-check";
import {
  type CarriedRowRecord,
  type FolderOwner,
  generationOf,
  isRecordableRow,
  ownerOf,
  ownerTextOf,
  rowOf,
  rowTextOf,
} from "./acp-carried-records.policy.ts";
import { parseJsonRecordLine } from "./acp-json.policy.ts";

/*
 * The records a launch witness's folder keeps of who holds it and which rows it has, as text. A record of another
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

const OWNER: fc.Arbitrary<FolderOwner> = fc.record({
  generation: fc.tuple(EPOCH, ORDINAL).map(([epoch, ordinal]) => generationOf(epoch, ordinal)),
  origin: fc.record({ pidDomain: SCOPE, bootId: SCOPE }),
  holder: fc.record({
    epoch: EPOCH,
    pid: fc.integer({ min: 2, max: 4_194_304 }),
    start: fc.constantFrom("48211937", "48211938"),
    pidDomain: SCOPE,
    bootId: SCOPE,
  }),
  session: fc.record({ id: SCOPE, hostSessionId: SCOPE }),
  isReleased: fc.boolean(),
});

const ROW: fc.Arbitrary<CarriedRowRecord> = fc.record({
  generation: fc.tuple(EPOCH, ORDINAL).map(([epoch, ordinal]) => generationOf(epoch, ordinal)),
  rowId: fc.stringMatching(/^acp-task-[a-f0-9-]{8,36}$/u),
  toolUseId: ID,
  launchName: ID,
  taskType: fc.constant("local_bash"),
  isBackgrounded: fc.boolean(),
});

/** The names of the fields a record's text has. */
function fieldsOf(text: string): ReadonlySet<string> {
  return new Set(Object.keys(parseJsonRecordLine(text.trim()) ?? {}));
}

test("an owner record reads back as what was written, whoever holds the folder", () => {
  fc.assert(
    fc.property(OWNER, (owner) => {
      expect(ownerOf(ownerTextOf(owner))).toEqual(owner);
    }),
  );
});

test("a row record reads back as what was written", () => {
  fc.assert(
    fc.property(ROW, (row) => {
      expect(rowOf(rowTextOf(row))).toEqual(row);
    }),
  );
});

test("a record holds ids alone: an owner's and a row's fields are the ones named, and nothing more", () => {
  fc.assert(
    fc.property(OWNER, ROW, (owner, row) => {
      expect(fieldsOf(ownerTextOf(owner))).toEqual(
        new Set(["format", "generation", "holder", "origin", "released", "session"]),
      );
      expect(fieldsOf(rowTextOf(row))).toEqual(
        new Set(["format", "generation", "isBackgrounded", "launchName", "rowId", "taskType", "toolUseId"]),
      );
    }),
  );
});

/** The same record as another build would write it, or as a write cut short would leave it. */
function altered(text: string, change: (record: Record<string, unknown>) => void): string {
  const record: unknown = JSON.parse(text);
  if (typeof record !== "object" || record === null) {
    throw new Error("the record is not an object");
  }
  const fields: Record<string, unknown> = { ...record };
  change(fields);
  return JSON.stringify(fields);
}

test("an owner record of another format, or one that is not whole, names no owner", () => {
  fc.assert(
    fc.property(OWNER, (owner) => {
      const text = ownerTextOf(owner);
      const without = (field: string): string =>
        altered(text, (record) => {
          delete record[field];
        });
      expect(ownerOf(undefined)).toBeUndefined();
      expect(ownerOf("")).toBeUndefined();
      expect(ownerOf(text.slice(0, text.length / 2))).toBeUndefined();
      expect(ownerOf(without("format"))).toBeUndefined();
      expect(ownerOf(without("origin"))).toBeUndefined();
      expect(ownerOf(without("holder"))).toBeUndefined();
      expect(ownerOf(without("session"))).toBeUndefined();
      expect(ownerOf(without("released"))).toBeUndefined();
      expect(
        ownerOf(
          altered(text, (record) => {
            record.format = 2;
          }),
        ),
      ).toBeUndefined();
      expect(
        ownerOf(
          altered(text, (record) => {
            record.generation = "7";
          }),
        ),
      ).toBeUndefined();
      expect(
        ownerOf(
          altered(text, (record) => {
            record.holder = { ...owner.holder, pid: 1 };
          }),
        ),
      ).toBeUndefined();
    }),
  );
});

test("a row record of another format, another kind of task, or an id that could not name its file is no row", () => {
  fc.assert(
    fc.property(ROW, (row) => {
      const text = rowTextOf(row);
      const with_ = (field: string, value: unknown): string =>
        altered(text, (record) => {
          record[field] = value;
        });
      expect(rowOf(undefined)).toBeUndefined();
      expect(rowOf(text.slice(0, text.length / 2))).toBeUndefined();
      expect(rowOf(with_("format", 0))).toBeUndefined();
      expect(rowOf(with_("generation", "1"))).toBeUndefined();
      expect(rowOf(with_("taskType", "local_agent"))).toBeUndefined();
      expect(rowOf(with_("rowId", "../owner"))).toBeUndefined();
      expect(rowOf(with_("isBackgrounded", "yes"))).toBeUndefined();
    }),
  );
});

test.each(["../owner", "a/b", "", "a b", "x".repeat(TOO_LONG), "row.json"])(
  "%j cannot name a row's record",
  (rowId) => {
    expect(isRecordableRow(rowId)).toBe(false);
  },
);

test("a generation is its translator's own random name and the count of its connections, so no two translators share one", () => {
  fc.assert(
    fc.property(EPOCH, EPOCH, ORDINAL, (one, other, ordinal) => {
      fc.pre(one !== other);
      expect(generationOf(one, ordinal)).not.toBe(generationOf(other, ordinal));
      expect(generationOf(one, ordinal)).not.toBe(generationOf(one, ordinal + 1));
    }),
  );
});
