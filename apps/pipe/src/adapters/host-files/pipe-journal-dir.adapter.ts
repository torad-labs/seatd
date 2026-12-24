import { chmodSync, lstatSync, mkdirSync, rmdirSync } from "node:fs";
import { type PrivateWrite, replacePrivateFile } from "@seatd/host/files/private-file";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { isJournalHealthKind } from "../../stream-v2/pipe-identity.policy.ts";
import type { PipeConsumerWatermark, PipeIdentityMapping } from "../../stream-v2/pipe-journal.types.ts";
import { readPrivateRecordSync } from "./private-record.adapter.ts";

/*
 * Private 0700 directory verification and atomic metadata files (`identity.json`, `watermarks.json`)
 * for a durable Pipe Stream v2 journal. Whole metadata files are always replaced atomically through
 * `@seatd/host/files/private-file` so a reader sees either the old receipt or the new one, never a half-file.
 */

/** Whether a program's record waits for the disk, so that a power cut takes nothing of it. */
type RecordWriting = Pick<PrivateWrite, "isSynced">;

const PRIVATE_DIR_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;
const STICKY_BIT = 0o1000;
const GROUP_AND_OTHER = 0o100;
const OCTAL_RADIX = 8;
const WRITE_DIGIT = /[2367]/u;
const UNSAFE_PATH = /[\p{Cc}\p{Cs}]/u;
const MAX_METADATA_BYTES = 131_072;
const JOURNAL_FILE_NAME = "journal.ndjson";
const IDENTITY_FILE_NAME = "identity.json";
const WATERMARKS_FILE_NAME = "watermarks.json";
const encoder = new TextEncoder();

interface JournalPaths {
  readonly directory: string;
  readonly journalFile: string;
  readonly identityFile: string;
  readonly watermarksFile: string;
}

function journalPathsOf(directory: string): JournalPaths {
  return {
    directory,
    journalFile: `${directory}/${JOURNAL_FILE_NAME}`,
    identityFile: `${directory}/${IDENTITY_FILE_NAME}`,
    watermarksFile: `${directory}/${WATERMARKS_FILE_NAME}`,
  };
}

/** Refuses relative paths, dot segments, control chars, symlinks, and non-sticky shared ancestors. */
function verifyTrustedAncestors(directory: string): void {
  const parts = directory.slice(1).split("/");
  if (
    !directory.startsWith("/") ||
    UNSAFE_PATH.test(directory) ||
    parts.some((part) => part === "" || part === "." || part === "..")
  ) {
    throw new Error("the stream-v2 directory must be an absolute path without empty, . or .. components");
  }
  let parent = "";
  for (const part of parts.slice(0, -1)) {
    parent += `/${part}`;
    const stat = lstatSync(parent);
    const isSticky = Math.floor(stat.mode / STICKY_BIT) % 2 === 1;
    const canOthersWrite = WRITE_DIGIT.test((stat.mode % GROUP_AND_OTHER).toString(OCTAL_RADIX));
    if (
      !stat.isDirectory() ||
      (stat.uid !== 0 && stat.uid !== process.getuid?.()) ||
      (canOthersWrite && !isSticky)
    ) {
      throw new Error("the stream-v2 directory must sit under real directories no other user can replace");
    }
  }
}

/** Verifies an existing journal directory is owned by this user alone with mode 0700 (no group/other bits). */
function verifyExistingPrivateJournalDir(directory: string): JournalPaths {
  verifyTrustedAncestors(directory);
  const stat = lstatSync(directory, { throwIfNoEntry: false });
  if (stat === undefined) {
    throw new Error("there is no stream-v2 journal directory at that path");
  }
  const uid = process.getuid?.();
  if (!stat.isDirectory() || (uid !== undefined && stat.uid !== uid) || stat.mode % GROUP_AND_OTHER !== 0) {
    throw new Error("the stream-v2 journal directory must belong to this user alone");
  }
  return journalPathsOf(directory);
}

/** Creates a brand-new 0700 journal directory, failing if the path already exists. */
function createPrivateJournalDir(directory: string): JournalPaths {
  verifyTrustedAncestors(directory);
  mkdirSync(directory, { mode: PRIVATE_DIR_MODE });
  try {
    chmodSync(directory, PRIVATE_DIR_MODE);
    return verifyExistingPrivateJournalDir(directory);
  } catch (error) {
    // It was made just now, and is still empty.
    rmdirSync(directory);
    throw error;
  }
}

/** A workflow needs what its program's record says. Any other program matters more than its record. */
function writingFor(isRequired: boolean): RecordWriting {
  return { isSynced: isRequired };
}

function writePrivateJsonAtomic(filePath: string, value: object | number, writing?: RecordWriting): void {
  const bytes = encoder.encode(`${JSON.stringify(value)}\n`);
  const written = replacePrivateFile(filePath, bytes, {
    mode: PRIVATE_FILE_MODE,
    unique: crypto.randomUUID(),
    isHidden: true,
    ...writing,
  });
  if (!written.ok) {
    throw new Error(`could not atomically persist ${filePath}: ${String(written.error.cause)}`);
  }
}

function writeIdentityReceiptSync(
  identityFile: string,
  identity: PipeIdentityMapping,
  writing?: RecordWriting,
): void {
  writePrivateJsonAtomic(identityFile, identity, writing);
}

function writeWatermarksReceiptSync(
  watermarksFile: string,
  watermarks: Readonly<Record<string, PipeConsumerWatermark>>,
  writing?: RecordWriting,
): void {
  writePrivateJsonAtomic(watermarksFile, watermarks, writing);
}

function readIdentityReceiptSync(identityFile: string): PipeIdentityMapping | undefined {
  const read = readPrivateRecordSync(identityFile, MAX_METADATA_BYTES);
  if (read.kind !== "record") {
    return undefined;
  }
  try {
    const parsed: JsonValue = JSON.parse(read.text);
    if (
      isJsonObjectValue(parsed) &&
      parsed.v === 2 &&
      typeof parsed.source === "string" &&
      typeof parsed.child === "number" &&
      typeof parsed.driverGeneration === "number" &&
      typeof parsed.catalogRev === "number" &&
      typeof parsed.health === "string" &&
      isJournalHealthKind(parsed.health) &&
      typeof parsed.isSealed === "boolean" &&
      typeof parsed.lastSeq === "number" &&
      typeof parsed.updatedAt === "number"
    ) {
      let seat: string | undefined;
      if (typeof parsed.seat === "string") {
        ({ seat } = parsed);
      }
      let episode: string | undefined;
      if (typeof parsed.episode === "string") {
        ({ episode } = parsed);
      }
      return {
        v: 2,
        source: parsed.source,
        ...(typeof parsed.parentSource === "string" && { parentSource: parsed.parentSource }),
        child: parsed.child,
        driverGeneration: parsed.driverGeneration,
        seat,
        episode,
        catalogRev: parsed.catalogRev,
        health: parsed.health,
        isSealed: parsed.isSealed,
        lastSeq: parsed.lastSeq,
        updatedAt: parsed.updatedAt,
      };
    }
  } catch (error: unknown) {
    if (!(error instanceof SyntaxError)) {
      throw error;
    }
  }
  return undefined;
}

function readWatermarksReceiptSync(watermarksFile: string): Readonly<Record<string, PipeConsumerWatermark>> {
  const read = readPrivateRecordSync(watermarksFile, MAX_METADATA_BYTES);
  if (read.kind !== "record") {
    return {};
  }
  try {
    const parsed: JsonValue = JSON.parse(read.text);
    if (!isJsonObjectValue(parsed)) {
      return {};
    }
    const result: Record<string, PipeConsumerWatermark> = {};
    for (const [consumer, entry] of Object.entries(parsed)) {
      if (
        isJsonObjectValue(entry) &&
        typeof entry.consumer === "string" &&
        typeof entry.ackSeq === "number" &&
        typeof entry.updatedAt === "number"
      ) {
        result[consumer] = {
          consumer: entry.consumer,
          ackSeq: entry.ackSeq,
          updatedAt: entry.updatedAt,
        };
      }
    }
    return result;
  } catch (error: unknown) {
    if (!(error instanceof SyntaxError)) {
      throw error;
    }
    return {};
  }
}

export type { JournalPaths, RecordWriting };
export {
  createPrivateJournalDir,
  IDENTITY_FILE_NAME,
  JOURNAL_FILE_NAME,
  journalPathsOf,
  PRIVATE_DIR_MODE,
  PRIVATE_FILE_MODE,
  readIdentityReceiptSync,
  readWatermarksReceiptSync,
  verifyExistingPrivateJournalDir,
  verifyTrustedAncestors,
  WATERMARKS_FILE_NAME,
  writeIdentityReceiptSync,
  writePrivateJsonAtomic,
  writeWatermarksReceiptSync,
  writingFor,
};
