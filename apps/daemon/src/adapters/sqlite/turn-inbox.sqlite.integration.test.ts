import type { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { createMemoryLogger } from "@seatd/host/logger.memory";
import { runTurnInboxRepositoryContract } from "#features/messaging/turn-inbox.repository.contract.ts";
import type { StoredTurnMessage } from "#features/messaging/turn-inbox.types.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { ownDatabasePath, removeOwnDatabase } from "./_own-database-file.ts";
import { openSeatdDatabase } from "./seatd-database.ts";
import { createTurnInboxRepositorySqlite } from "./turn-inbox.sqlite.ts";

const ADMITTED_AT = 1000;
const FINAL_AT = 5000;

// The contract opens a database for each of its tests, and they all stay open until the file's tests are done.
const openDatabases = new DisposableStack();

afterAll(() => {
  openDatabases.dispose();
});

function openMemoryDatabase(): Database {
  return openDatabases.use(openSeatdDatabase({ path: ":memory:" })).database;
}

function repositoryOf(database: Database): ReturnType<typeof createTurnInboxRepositorySqlite> {
  return createTurnInboxRepositorySqlite({ database, logger: createMemoryLogger() });
}

runTurnInboxRepositoryContract("the SQLite turn inbox repository", () => repositoryOf(openMemoryDatabase()));

function seatName(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`${raw} is not a canonical seat name`);
  }
  return parsed.value;
}

function waitingMessage(messageId: string): StoredTurnMessage {
  return {
    messageId,
    seat: seatName("builder-a"),
    id: `key-${messageId}`,
    origin: "verb",
    sender: "host",
    text: "host: deploy the branch",
    sent: { text: "deploy the branch", attachments: [] },
    textHash: "hash",
    run: 900,
    stage: "waiting",
    answers: [`{"id":"key-${messageId}","receipt":"accepted","ahead":0,"from":"host"}`],
    seam: { kind: "terminal", nowOrder: 0, isInterrupted: false, typedPieces: 0, attempts: 0 },
    admittedAt: ADMITTED_AT,
    updatedAt: ADMITTED_AT,
    finalAt: undefined,
  };
}

interface WordsCells {
  readonly text: string;
  readonly sentCell: string;
}

function wordsCellsOf(database: Database, messageId: string): WordsCells | null {
  return database
    .query<WordsCells, [string]>("SELECT text, item AS sentCell FROM turn_inbox WHERE message_id = ?")
    .get(messageId);
}

function answersCellOf(database: Database): string | undefined {
  return database.query<{ answers: string }, []>("SELECT answers FROM turn_inbox").get()?.answers;
}

describe("the SQLite turn inbox's cells", () => {
  test("finalization erases the words, not the ordered JSON answers", () => {
    using seatd = openSeatdDatabase({ path: ":memory:" });
    const repository = repositoryOf(seatd.database);
    const message = waitingMessage("m-1");
    const later = '{"id":"key-m-1","receipt":"accepted","ahead":0,"from":"host","durable":true}';
    const answers = [...message.answers, later];
    const answersCell = `[${message.answers[0]},${later}]`;
    repository.insert({ ...message, answers });
    expect(wordsCellsOf(seatd.database, "m-1")).toEqual({
      text: "host: deploy the branch",
      sentCell: '{"text":"deploy the branch","attachments":[]}',
    });
    expect(answersCellOf(seatd.database)).toBe(answersCell);
    expect(repository.findByMessageId("m-1")?.answers).toEqual(answers);
    repository.update({ ...message, answers, stage: "final", finalAt: FINAL_AT, updatedAt: FINAL_AT });
    expect(wordsCellsOf(seatd.database, "m-1")).toEqual({ text: "", sentCell: "{}" });
    expect(answersCellOf(seatd.database)).toBe(answersCell);
    expect(repository.findByMessageId("m-1")?.answers).toEqual(answers);
  });
});

const NOT_JSON = "answers that are not valid JSON";
const NOT_OBJECTS = "answers that are not a list of JSON objects";
const NEITHER_SEAM = "seam facts of neither seam";
const NOT_AN_ITEM = "an item that is not his words and files";

const DAMAGED_ROWS = [
  { id: "broken", column: "answers", cell: "not json", reason: NOT_JSON },
  { id: "single", column: "answers", cell: '{"id":"key-single","receipt":"accepted"}', reason: NOT_OBJECTS },
  { id: "encoded", column: "answers", cell: '[{},"{\\"id\\":\\"key-encoded\\"}"]', reason: NOT_OBJECTS },
  { id: "number", column: "answers", cell: "[1]", reason: NOT_OBJECTS },
  { id: "empty", column: "seam", cell: "{}", reason: NEITHER_SEAM },
  { id: "terminal", column: "seam", cell: '{"kind":"terminal","nowOrder":0}', reason: NEITHER_SEAM },
  {
    id: "phase",
    column: "seam",
    cell: '{"kind":"pipe","uuid":"u","phase":"typing","isNow":false,"write":"none"}',
    reason: NEITHER_SEAM,
  },
  {
    id: "program",
    column: "seam",
    cell: '{"kind":"pipe","uuid":"u","phase":"waiting","isNow":false,"isProgram":"yes","write":"none"}',
    reason: NEITHER_SEAM,
  },
  {
    id: "offset",
    column: "seam",
    cell: '{"kind":"pipe","uuid":"u","phase":"waiting","isNow":false,"write":"none","mark":{"offset":"0"}}',
    reason: NEITHER_SEAM,
  },
  { id: "words", column: "item", cell: '{"text":"deploy the branch"}', reason: NOT_AN_ITEM },
  {
    id: "file",
    column: "item",
    cell: '{"text":"deploy the branch","attachments":[{"name":"x.png"}]}',
    reason: NOT_AN_ITEM,
  },
] as const;

test("open scans preserve healthy neighbors in order and identify each damaged cell without its contents", () => {
  using seatd = openSeatdDatabase({ path: ":memory:" });
  const logger = createMemoryLogger();
  const repository = createTurnInboxRepositorySqlite({ database: seatd.database, logger });
  const first = waitingMessage("first");
  const last = waitingMessage("last");
  repository.insert(first);
  for (const { id, column, cell } of DAMAGED_ROWS) {
    repository.insert(waitingMessage(id));
    seatd.database.run(`UPDATE turn_inbox SET ${column} = ? WHERE message_id = ?`, [cell, id]);
  }
  repository.insert(last);

  expect(repository.listOpen()).toEqual([first, last]);
  expect(logger.lines()).toEqual(
    DAMAGED_ROWS.map(({ id }) => ({
      level: "warn",
      message: "skipping an unreadable turn inbox row",
      fields: { seat: first.seat, messageId: id, errorType: "Error" },
    })),
  );
  expect(repository.openOf(first.seat)).toEqual([first, last]);

  // A single lookup must fail, not pretend the message is absent or deliver a partial answer list.
  for (const { id, reason } of DAMAGED_ROWS) {
    expect(() => repository.findByMessageId(id), id).toThrow(`turn message ${id} has ${reason}`);
  }
});

describe("the SQLite turn inbox's checks", () => {
  test("the schema and reader both reject invalid enums without hiding an intact sibling", () => {
    using seatd = openSeatdDatabase({ path: ":memory:" });
    const repository = repositoryOf(seatd.database);
    const intact = waitingMessage("intact");
    repository.insert(intact);
    const invalid = [
      ["stage", "typing"],
      ["origin", "phone"],
    ] as const;
    for (const [column, value] of invalid) {
      repository.insert(waitingMessage(column));
      expect(
        () => seatd.database.run(`UPDATE turn_inbox SET ${column} = ? WHERE message_id = ?`, [value, column]),
        column,
      ).toThrow("CHECK constraint failed");
    }
    seatd.database.run("PRAGMA ignore_check_constraints = ON");
    for (const [column, value] of invalid) {
      seatd.database.run(`UPDATE turn_inbox SET ${column} = ? WHERE message_id = ?`, [value, column]);
      expect(() => repository.findByMessageId(column), column).toThrow(
        `turn message ${column} has an unknown ${column}: ${value}`,
      );
    }
    expect(repository.findByMessageId("intact")).toEqual(intact);
    expect(repository.listOpen()).toEqual([intact]);
  });

  test("the table holds what being over means: a final stage has final_at, and a row that is over keeps no words", () => {
    using seatd = openSeatdDatabase({ path: ":memory:" });
    const repository = repositoryOf(seatd.database);
    repository.insert(waitingMessage("m-1"));
    expect(() => seatd.database.run("UPDATE turn_inbox SET stage = 'final'")).toThrow();
    expect(() => seatd.database.run("UPDATE turn_inbox SET final_at = 5000")).toThrow();
    expect(() => seatd.database.run("UPDATE turn_inbox SET final_at = 5000, text = ''")).toThrow();
    // The decoder must refuse a retained item even if a broken writer bypassed the table checks.
    seatd.database.run("PRAGMA ignore_check_constraints = ON");
    seatd.database.run("UPDATE turn_inbox SET final_at = ?, text = ''", [FINAL_AT]);
    seatd.database.run("PRAGMA ignore_check_constraints = OFF");
    expect(() => repository.findByMessageId("m-1")).toThrow("is over and still holds its item");
    // Settled: over at stage entered, its words gone (35-durable-turn-inbox.md section 5.2, T16).
    seatd.database.run("UPDATE turn_inbox SET stage = 'entered', final_at = 5000, text = '', item = '{}'");
    seatd.database.run("UPDATE turn_inbox SET stage = 'final'");
    expect(
      seatd.database.query<{ stage: string }, []>("SELECT stage FROM turn_inbox WHERE final_at = 5000").get()
        ?.stage,
    ).toBe("final");
  });
});

/** File-backed coverage: surviving a restart needs a file. Each test owns its file. */
describe("the SQLite turn inbox across a restart", () => {
  test("a message stored by one daemon is found, open, by the next one to open the file", () => {
    const path = ownDatabasePath("sqlite-turn-inbox");
    try {
      const message = waitingMessage("m-1");
      {
        using first = openSeatdDatabase({ path });
        repositoryOf(first.database).insert(message);
      }
      using next = openSeatdDatabase({ path });
      const repository = repositoryOf(next.database);
      expect(repository.openOf(message.seat)).toEqual([message]);
      expect(repository.find(message.seat, message.id)).toEqual(message);
    } finally {
      removeOwnDatabase(path);
    }
  });
});
