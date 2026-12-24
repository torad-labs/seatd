import { lstatSync } from "node:fs";
import { replacePrivateFile, writePrivateFile } from "@seatd/host/files/private-file";
import type { Ledger } from "../../actions-v2/action-ledger.machine.ts";
import type { ActionLedger, Journal, Snapshot } from "../../actions-v2/action-ledger.port.ts";
import type { LaunchReceipt } from "../../actions-v2/managed-launch.service.ts";
import type { RecordWriting } from "./pipe-journal-dir.adapter.ts";
import {
  listPrivateFolderSync,
  privateFolderRefusalSync,
  readPrivateRecordSync,
} from "./private-record.adapter.ts";

const MAX_RECORD = 67_108_864;
const encoder = new TextEncoder();
function checkFolder(directory: string): void {
  const refusal = privateFolderRefusalSync(directory);
  if (refusal !== undefined) {
    throw new Error(`private action directory required: ${refusal}`);
  }
}
interface RecordPlace {
  readonly directory: string;
  readonly writing: RecordWriting | undefined;
}
function write({ directory, writing }: RecordPlace, name: string, value: unknown): void {
  checkFolder(directory);
  const text = JSON.stringify(value);
  const checksum = Bun.CryptoHasher.hash("sha256", text, "hex");
  const bytes = encoder.encode(`${checksum}\n${text}`);
  if (bytes.length > MAX_RECORD) {
    throw new Error("action transaction too large");
  }
  const result = writePrivateFile(`${directory}/${name}`, bytes, {
    mode: 0o600,
    unique: crypto.randomUUID(),
    ...writing,
  });
  if (!result.ok) {
    throw result.error.cause;
  }
  if (result.value.folderSync === "unconfirmed") {
    throw result.value.cause;
  }
}
function read<T>(path: string): T {
  const result = readPrivateRecordSync(path, Math.min(lstatSync(path).size, MAX_RECORD));
  if (result.kind !== "record") {
    throw new Error("missing or unreadable action transaction");
  }
  const split = result.text.indexOf("\n");
  const text = result.text.slice(split + 1);
  if (split < 0 || Bun.CryptoHasher.hash("sha256", text, "hex") !== result.text.slice(0, split)) {
    throw new Error("damaged action transaction");
  }
  return JSON.parse(text);
}

// New revisions use an exclusive link, so two recovering writers cannot both
// win the same revision. A torn private temporary is never a committed record.
// Nor is an empty file at the end: a power cut leaves one where the disk had the
// name and not yet what was in it, as it can for a program whose record is not synced.
function journal<T>(
  place: RecordPlace,
  prefix: string,
  codec: {
    delta(previous: T | undefined, value: T): T;
    restore(previous: T | undefined, delta: T): T;
  },
): Journal<T> {
  const { directory } = place;
  let latest: Snapshot<T> | undefined;
  function load(): Snapshot<T> | undefined {
    const listing = listPrivateFolderSync(directory);
    if (listing.kind !== "names") {
      throw new Error("private action directory unavailable");
    }
    const names = listing.names.filter((name) => name.startsWith(prefix) && !name.endsWith(".tmp"));
    let last = names.length;
    while (last > (latest?.revision ?? 0) && lstatSync(`${directory}/${prefix}${last}`).size === 0) {
      last -= 1;
    }
    for (let revision = (latest?.revision ?? 0) + 1; revision <= last; revision += 1) {
      const delta = read<T>(`${directory}/${prefix}${revision}`);
      latest = { revision, value: codec.restore(latest?.value, delta) };
    }
    if (last !== (latest?.revision ?? 0)) {
      throw new Error("action history lost");
    }
    return structuredClone(latest);
  }
  function commit(revision: number, value: T): void {
    if ((latest?.revision ?? 0) !== revision) {
      throw new Error("stale journal writer");
    }
    write(place, `${prefix}${revision + 1}`, codec.delta(latest?.value, value));
    latest = { revision: revision + 1, value: structuredClone(value) };
  }
  return { load, commit };
}

function actionJournal(directory: string, writing?: RecordWriting): ActionLedger {
  return journal<Ledger>({ directory, writing }, "ledger-", {
    delta(previous: Ledger | undefined, value: Ledger): Ledger {
      const watermark = previous?.seq ?? 0;
      return { ...value, rows: value.rows.filter((row) => row.receipt.seq > watermark) };
    },
    restore(previous: Ledger | undefined, delta: Ledger): Ledger {
      const rows = new Map(previous?.rows.map((row) => [row.admission, row]));
      for (const row of delta.rows) {
        rows.set(row.admission, row);
      }
      return { ...delta, rows: [...rows.values()] };
    },
  });
}
function launchJournal(directory: string, writing?: RecordWriting): Journal<LaunchReceipt> {
  return journal<LaunchReceipt>({ directory, writing }, "launch-", {
    delta: (_previous: LaunchReceipt | undefined, value: LaunchReceipt): LaunchReceipt => value,
    restore: (_previous: LaunchReceipt | undefined, value: LaunchReceipt): LaunchReceipt => value,
  });
}

const TOKEN_MODE = 0o600;

function writeActionOwnerToken(directory: string, token: string, writing?: RecordWriting): string {
  checkFolder(directory);
  const path = `${directory}/owner.token`;
  const written = replacePrivateFile(path, encoder.encode(`${token}\n`), {
    mode: TOKEN_MODE,
    unique: crypto.randomUUID(),
    ...writing,
  });
  if (!written.ok) {
    throw written.error.cause;
  }
  return path;
}

export { actionJournal, launchJournal, writeActionOwnerToken };
