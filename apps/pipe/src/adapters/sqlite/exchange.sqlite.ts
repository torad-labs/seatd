import { Database } from "bun:sqlite";
import type { Command, Dispatch, Observation } from "../../stream/operation.types.ts";
import { summary } from "./exchange-fields.policy.ts";

/** One fresh owner-only directory per binding. Never opened as an input to routing. */
function exchangeJournal(dir: string): {
  readonly path: string;
  write(
    exchange: Command | Observation,
    options: {
      readonly direction: "to-adapter" | "to-translator";
      readonly phase: "attempt" | "observation" | "outcome" | "failure" | Dispatch;
    },
  ): void;
  close(): void;
} {
  const path = `${dir}/exchange.sqlite`;
  const db = new Database(path, { create: true, readwrite: true });
  const salt = crypto.randomUUID();
  const alias = (id: string): string => new Bun.CryptoHasher("sha256", salt).update(id).digest("hex");
  try {
    db.run("PRAGMA busy_timeout = 2000");
    db.run(
      "CREATE TABLE exchange(seq INTEGER PRIMARY KEY, at_ms INTEGER, direction TEXT, operation TEXT, correlation TEXT, phase TEXT, data TEXT)",
    );
    const insert = db.prepare(
      "INSERT INTO exchange(at_ms,direction,operation,correlation,phase,data) VALUES(?,?,?,?,?,?)",
    );
    return {
      path,
      write(
        exchange: Command | Observation,
        options: {
          readonly direction: "to-adapter" | "to-translator";
          readonly phase: "attempt" | "observation" | "outcome" | "failure" | Dispatch;
        },
      ): void {
        const details = summary(exchange, alias);
        let { phase } = options;
        if (phase === "observation" && exchange.kind === "ack" && details.ownerSelection === true) {
          phase = "outcome";
        }
        insert.run(
          Date.now(),
          options.direction,
          exchange.kind,
          alias(exchange.id),
          phase,
          JSON.stringify(details),
        );
      },
      close: (): void => db.close(),
    };
  } catch (error: unknown) {
    db.close();
    throw error;
  }
}

function readJournal(path: string): unknown[] {
  const db = new Database(path, { readonly: true });
  try {
    return db.query("SELECT seq,direction,phase,operation,correlation FROM exchange ORDER BY seq").all();
  } finally {
    db.close();
  }
}

/** Integration assertions may inspect an existing journal, never write into one. */
function exchangeRecords(path: string): Database {
  return new Database(path, { readonly: true });
}

export { exchangeJournal, exchangeRecords, readJournal };
