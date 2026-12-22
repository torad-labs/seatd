import type { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { runTurnInboxRepositoryContract } from "#features/messaging/turn-inbox.repository.contract.ts";
import type { StoredTurnMessage } from "#features/messaging/turn-inbox.types.ts";
import { createMemoryLogger } from "#kernel/logger.memory.ts";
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

describe("the SQLite turn inbox's cells", () => {
  test("an open message's words are in its row, and a message that is over holds '' and '{}' there", () => {
    using seatd = openSeatdDatabase({ path: ":memory:" });
    const repository = repositoryOf(seatd.database);
    const message = waitingMessage("m-1");
    repository.insert(message);
    expect(wordsCellsOf(seatd.database, "m-1")).toEqual({
      text: "host: deploy the branch",
      sentCell: '{"text":"deploy the branch","attachments":[]}',
    });
    repository.update({ ...message, stage: "final", finalAt: FINAL_AT, updatedAt: FINAL_AT });
    expect(wordsCellsOf(seatd.database, "m-1")).toEqual({ text: "", sentCell: "{}" });
  });

  test("the answers cell is one JSON list of the answers, and each comes back as the text it was written as", () => {
    using seatd = openSeatdDatabase({ path: ":memory:" });
    const repository = repositoryOf(seatd.database);
    const message = waitingMessage("m-1");
    const later = '{"id":"key-m-1","receipt":"accepted","ahead":0,"from":"host","durable":true}';
    repository.insert({ ...message, answers: [...message.answers, later] });
    expect(
      seatd.database.query<{ answers: string }, []>("SELECT answers FROM turn_inbox").get()?.answers,
    ).toBe(`[${message.answers[0]},${later}]`);
    expect(repository.findByMessageId("m-1")?.answers).toEqual([...message.answers, later]);
  });
});

test("open scans skip an undecodable row and still return its neighbors", () => {
  using seatd = openSeatdDatabase({ path: ":memory:" });
  const logger = createMemoryLogger();
  const repository = createTurnInboxRepositorySqlite({ database: seatd.database, logger });
  const bad = waitingMessage("bad-row");
  const good = waitingMessage("other-row");
  repository.insert(bad);
  repository.insert(good);
  seatd.database.run("UPDATE turn_inbox SET seam = '{}' WHERE message_id = ?", [bad.messageId]);

  expect(repository.listOpen()).toEqual([good]);
  expect(logger.lines()).toEqual([
    {
      level: "warn",
      message: "skipping an unreadable turn inbox row",
      fields: { seat: bad.seat, messageId: bad.messageId, errorType: "Error" },
    },
  ]);
  expect(repository.openOf(good.seat)).toEqual([good]);
  expect(() => repository.findByMessageId(bad.messageId)).toThrow();
});

describe("the SQLite turn inbox's rows it did not write", () => {
  test.each([
    ["answers", "not json"],
    ["answers", '{"id":"key-m-1","receipt":"accepted"}'],
    ["answers", '["{\\"id\\":\\"key-m-1\\"}"]'],
    ["answers", "[1]"],
    ["seam", '{"kind":"terminal","nowOrder":0}'],
    ["seam", '{"kind":"pipe","uuid":"u","phase":"typing","isNow":false,"write":"none"}'],
    ["seam", '{"kind":"pipe","uuid":"u","phase":"waiting","isNow":false,"isProgram":"yes","write":"none"}'],
    [
      "seam",
      '{"kind":"pipe","uuid":"u","phase":"waiting","isNow":false,"write":"none","mark":{"offset":"0"}}',
    ],
    ["item", '{"text":"deploy the branch"}'],
    ["item", '{"text":"deploy the branch","attachments":[{"name":"x.png"}]}'],
    ["stage", "typing"],
    ["origin", "phone"],
  ])(
    "a row whose %s cell holds %s is a row this store did not write, and reading it throws",
    (column, cell) => {
      using seatd = openSeatdDatabase({ path: ":memory:" });
      const repository = repositoryOf(seatd.database);
      repository.insert(waitingMessage("m-1"));
      // CHECK holds stage and origin to their sets, so a store that broke them is one with its checks off.
      seatd.database.run("PRAGMA ignore_check_constraints = ON");
      seatd.database.run(`UPDATE turn_inbox SET ${column} = ? WHERE message_id = ?`, [cell, "m-1"]);
      expect(() => repository.findByMessageId("m-1")).toThrow();
    },
  );

  test("a message that is over and still holds its item is a row this store did not write", () => {
    using seatd = openSeatdDatabase({ path: ":memory:" });
    const repository = repositoryOf(seatd.database);
    repository.insert(waitingMessage("m-1"));
    // The table refuses such a row (the CHECKs below), so a store that holds one is one with its checks off.
    seatd.database.run("PRAGMA ignore_check_constraints = ON");
    seatd.database.run("UPDATE turn_inbox SET final_at = ? WHERE message_id = ?", [FINAL_AT, "m-1"]);
    expect(() => repository.findByMessageId("m-1")).toThrow();
  });
});

describe("the SQLite turn inbox's checks", () => {
  test("the stage and the origin are held by the table to the sets section 3.1 names", () => {
    using seatd = openSeatdDatabase({ path: ":memory:" });
    const repository = repositoryOf(seatd.database);
    repository.insert(waitingMessage("m-1"));
    expect(() => seatd.database.run("UPDATE turn_inbox SET stage = 'typing'")).toThrow();
    expect(() => seatd.database.run("UPDATE turn_inbox SET origin = 'phone'")).toThrow();
  });

  test("the table holds what being over means: a final stage has final_at, and a row that is over keeps no words", () => {
    using seatd = openSeatdDatabase({ path: ":memory:" });
    repositoryOf(seatd.database).insert(waitingMessage("m-1"));
    expect(() => seatd.database.run("UPDATE turn_inbox SET stage = 'final'")).toThrow();
    expect(() => seatd.database.run("UPDATE turn_inbox SET final_at = 5000")).toThrow();
    expect(() => seatd.database.run("UPDATE turn_inbox SET final_at = 5000, text = ''")).toThrow();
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
