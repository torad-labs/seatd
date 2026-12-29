import { Database } from "bun:sqlite";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import type { Command, Dispatch, Observation } from "../../stream/operation.types.ts";

/** Closed projection. No raw UUIDs, unknown keys, free text, credentials, tool inputs or error strings. */
function summary(exchange: Command | Observation, alias: (id: string) => string): JsonRecord {
  switch (exchange.kind) {
    case "boundary":
      return { intent: exchange.intent, fieldCount: Object.keys(exchange.fields).length };
    case "queueUpdate":
      return {
        target: alias(exchange.target),
        priority: exchange.priority,
        ...(typeof exchange.before === "string" && { before: alias(exchange.before) }),
      };
    case "withdraw":
      return { target: alias(exchange.target) };
    case "review":
      return { callback: alias(exchange.callback), call: alias(exchange.call) };
    case "taskStarted":
    case "taskEnded":
      return {
        target: alias(exchange.task),
        call: alias(exchange.call),
        category: exchange.category,
        outcome: exchange.outcome ?? "open",
      };
    case "childProgress":
      return { child: alias(exchange.child), step: exchange.step };
    case "pickup":
    case "toolProgress":
      return { step: exchange.step };
    default:
      return detail(exchange, alias);
  }
}
function detail(exchange: Command | Observation, alias: (id: string) => string): JsonRecord {
  switch (exchange.kind) {
    case "waiting":
      return { waiting: exchange.isWaiting, count: exchange.previews.length };
    case "open":
      return {
        hasReview: exchange.review !== undefined,
        folders: exchange.folders?.length ?? 0,
        hasModel: exchange.model !== undefined,
        hasEffort: exchange.effort !== undefined,
      };
    case "defer":
    case "submit":
    case "steer":
      return { lengths: exchange.parts.map((part) => part.length) };
    case "decision":
      return { verdict: exchange.verdict };
    case "ready":
      return { conversation: alias(exchange.conversation), hasModel: exchange.model !== undefined };
    case "progress":
      return { step: exchange.step, length: exchange.text.length, isDone: exchange.state === "DONE" };
    case "stopHook":
      return { termination: exchange.termination ?? "absent" };
    case "terminal":
      return { status: exchange.status, hasUsage: exchange.result.usage !== undefined };
    case "taskOutput":
    case "stopTask":
      return {
        ...("target" in exchange && { target: alias(exchange.target) }),
        ...("isByPerson" in exchange && { isByPerson: exchange.isByPerson }),
      };
    case "ask":
      return { call: alias(exchange.call), hasChild: exchange.child !== undefined };
    case "unavailable":
      return { reason: exchange.reason };
    case "unmapped":
      return { operationAlias: alias(exchange.name) };
    default:
      return {};
  }
}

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
        insert.run(
          Date.now(),
          options.direction,
          exchange.kind,
          alias(exchange.id),
          options.phase,
          JSON.stringify(summary(exchange, alias)),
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

export { exchangeJournal, readJournal };
