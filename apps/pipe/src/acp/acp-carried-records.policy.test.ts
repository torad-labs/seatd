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
      expect(fieldsOf(ownerTextOf(owner))).toEqual(new Set(["format", "generation", "origin", "session"]));
      expect(fieldsOf(rowTextOf(row))).toEqual(
        new Set([
          "format",
          "generation",
          "isBackgrounded",
          "launch",
          "launchName",
          "rowId",
          "taskType",
          "toolUseId",
        ]),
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
      expect(ownerOf(without("session"))).toBeUndefined();
      // The format before this one named a folder's holder by its pid: such a record is another build's.
      expect(
        ownerOf(
          altered(text, (record) => {
            record.format = 1;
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
      // What a row is known by is an id, never a line of a command or of a prompt.
      expect(rowOf(with_("toolUseId", "sleep 600; echo done"))).toBeUndefined();
      expect(rowOf(with_("launchName", "rm -rf /"))).toBeUndefined();
      // Its launch is a token the hook minted, or one of the two words for none: never a name, or anything else.
      expect(rowOf(with_("launch", "call-a"))).toBeUndefined();
      expect(rowOf(with_("launch", "sleep 600"))).toBeUndefined();
      expect(rowOf(with_("launch", null))).toBeUndefined();
      expect(rowOf(with_("isBackgrounded", "yes"))).toBeUndefined();
    }),
  );
});

const TOKEN = "0a1b2c3d-0000-4000-8000-00000000000a";

test.each([
  { said: "pending", launch: undefined },
  { said: "unnamed", launch: "unnamed" as const },
  { said: "conflict", launch: "conflict" as const },
  { said: TOKEN, launch: TOKEN },
])(
  "a row's record says $said of its launch and reads back as that alone: bound to none and to be looked up, bound to none and never looked up, disputed, or bound",
  ({ said, launch }) => {
    const row: CarriedRowRecord = {
      generation: generationOf("0".repeat(EPOCH_DIGITS), 1),
      rowId: "acp-task-00000000-0000-4000-8000-000000000001",
      toolUseId: "call-a",
      launchName: "call-a",
      launch,
      taskType: "local_bash",
      isBackgrounded: true,
    };
    const text = rowTextOf(row);
    expect(parseJsonRecordLine(text.trim())?.launch).toBe(said);
    expect(rowOf(text)).toEqual(row);
    expect(isRecordableRow(row)).toBe(true);
  },
);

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

test.each(["call-a#1", "call-a#27", "conversation-1/task-3#2"])(
  "a row's record says it is of the invocation %j and reads back as that, and a record that does not say reads back as one that does not",
  (invocation) => {
    const row: CarriedRowRecord = { ...WAITING_ROW, invocation };
    expect(parseJsonRecordLine(rowTextOf(row).trim())?.invocation).toBe(invocation);
    expect(rowOf(rowTextOf(row))).toEqual(row);
    expect(isRecordableRow(row)).toBe(true);

    const unsaid = rowTextOf(WAITING_ROW);
    expect(parseJsonRecordLine(unsaid.trim())).not.toHaveProperty("invocation");
    expect(rowOf(unsaid)).toEqual(WAITING_ROW);
  },
);

test.each(["call-a", "call-a#0", "call-a#", "#1", "sleep 600#1", "call;a#1", "../task-1#1", "call-a#1#x"])(
  "a record that says its row is of the invocation %j, which names none, is no record, and no row is recorded so",
  (invocation) => {
    const written = { ...parseJsonRecordLine(rowTextOf(WAITING_ROW).trim()), invocation };
    expect(rowOf(`${JSON.stringify(written)}\n`)).toBeUndefined();
    expect(isRecordableRow({ ...WAITING_ROW, invocation })).toBe(false);
  },
);

test("a record whose invocation is no text is no record", () => {
  const written = { ...parseJsonRecordLine(rowTextOf(WAITING_ROW).trim()), invocation: 1 };
  expect(rowOf(`${JSON.stringify(written)}\n`)).toBeUndefined();
});

test("a row's record says what agy named its invocation's task and reads back as that, beside its invocation or alone", () => {
  const task = "conversation-1/task-3";
  for (const row of [
    { ...WAITING_ROW, task },
    { ...WAITING_ROW, invocation: "call-a#1", task },
  ]) {
    expect(parseJsonRecordLine(rowTextOf(row).trim())?.task).toBe(task);
    expect(rowOf(rowTextOf(row))).toEqual(row);
    expect(isRecordableRow(row)).toBe(true);
  }
  // A record that does not say reads back as one that does not: an earlier record is what it was.
  const unsaid = rowTextOf({ ...WAITING_ROW, invocation: "call-a#1" });
  expect(parseJsonRecordLine(unsaid.trim())).not.toHaveProperty("task");
  expect(rowOf(unsaid)).not.toHaveProperty("task");
});

test.each(["sleep 600", "", "a b", "call;a", "conv/task-x", "../task-1"])(
  "a record that says its row's task is %j, which names none, is no record, and no row is recorded so",
  (task) => {
    const written = { ...parseJsonRecordLine(rowTextOf(WAITING_ROW).trim()), task };
    expect(rowOf(`${JSON.stringify(written)}\n`)).toBeUndefined();
    expect(isRecordableRow({ ...WAITING_ROW, task })).toBe(false);
  },
);

test("a record whose task is no text is no record", () => {
  const written = { ...parseJsonRecordLine(rowTextOf(WAITING_ROW).trim()), task: 7 };
  expect(rowOf(`${JSON.stringify(written)}\n`)).toBeUndefined();
});

test.each(["../owner", "a/b", "", "a b", "x".repeat(TOO_LONG), "row.json"])(
  "%j cannot name a row's record",
  (rowId) => {
    expect(isRowId(rowId)).toBe(false);
    expect(isRecordableRow({ rowId, toolUseId: "call-a", launchName: "call-a", launch: undefined })).toBe(
      false,
    );
  },
);

test.each(["sleep 600", "", "a b", "call;a", "conv/task-x", "../task-1"])(
  "a row known by %j, which is no id, is never recorded",
  (name) => {
    const rowId = "acp-task-00000000-0000-4000-8000-000000000001";
    expect(isRecordableRow({ rowId, toolUseId: name, launchName: "call-a", launch: undefined })).toBe(false);
    expect(isRecordableRow({ rowId, toolUseId: "call-a", launchName: name, launch: undefined })).toBe(false);
    const named = { rowId, toolUseId: "call-a", launchName: "conversation-1/task-3" };
    expect(isRecordableRow({ ...named, launch: undefined })).toBe(true);
    expect(isRecordableRow({ ...named, launch: name })).toBe(false);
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
