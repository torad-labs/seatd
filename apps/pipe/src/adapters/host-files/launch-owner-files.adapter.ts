import { linkSync, rmSync } from "node:fs";
import { swapPrivateFile } from "@seatd/host/files/private-file";
import { RECORD_BYTES } from "./launch-carry-files.adapter.ts";
import { readPrivateRecordSync } from "./private-record.adapter.ts";
import { noteWritten } from "./replace-file.adapter.ts";

/*
 * How a folder's owner record (`owner.json`, `launch-carry-files.adapter.ts`) is replaced: only while it still says
 * what its replacer read, with no other writer able to come between the two (`swapPrivateFile`). The record now at
 * its name is taken aside, which moves that very file and no later one, and read there; the new record is then made
 * at the name by link(2), which refuses a name that is taken. A record written at the name meanwhile is never written
 * over, and one not as expected goes back. While a record is aside its name is empty, which every reader takes for a
 * record not known, never for a folder that is nobody's (`acp-carried-reads.adapter.ts`). Only a holder of the
 * folder's lease replaces it, and one that dies part-way leaves the record aside for `settleOwnerSync`.
 */

/** Where an owner record is while it is being replaced: never read as the folder's owner. */
const OWNER_TAKEN = "owner.json.taken";
const OWNER_FILE_MODE = 0o600;
const encoder = new TextEncoder();

function codeOf(error: unknown): string | undefined {
  if (error instanceof Error && "code" in error && typeof error.code === "string") {
    return error.code;
  }
  return undefined;
}

/**
 * Settles an owner record a replace left aside when its translator died part-way, for a holder of the folder's lease
 * before it reads the record: with no record at its name the one aside is put back, since the replace that took it
 * never made another; beside one, it is the record that was replaced, and is removed.
 */
function settleOwnerSync(dir: string): void {
  const aside = readPrivateRecordSync(`${dir}/${OWNER_TAKEN}`, RECORD_BYTES);
  if (aside.kind === "absent") {
    return;
  }
  try {
    linkSync(`${dir}/${OWNER_TAKEN}`, `${dir}/owner.json`);
  } catch (error: unknown) {
    if (codeOf(error) !== "EEXIST") {
      throw error;
    }
  }
  rmSync(`${dir}/${OWNER_TAKEN}`, { force: true });
}

/**
 * Replaces a folder's owner record with `text` only if it still reads as expected (`isExpected`): false, with the
 * record left as it is, when there is none, when it is not as expected, or when another was made at its name
 * meanwhile. A write that fails otherwise puts the record back and throws.
 */
function replaceOwnerIfSync(dir: string, isExpected: (text: string) => boolean, text: string): boolean {
  settleOwnerSync(dir);
  const swapped = swapPrivateFile(`${dir}/owner.json`, encoder.encode(text), {
    mode: OWNER_FILE_MODE,
    unique: crypto.randomUUID(),
    taken: `${dir}/${OWNER_TAKEN}`,
    isExpected: (taken: string): boolean => {
      const read = readPrivateRecordSync(taken, RECORD_BYTES);
      return read.kind === "record" && isExpected(read.text);
    },
  });
  if (swapped.ok) {
    noteWritten(`${dir}/owner.json`, swapped.value);
    return true;
  }
  const { step, cause } = swapped.error;
  const isRefused =
    (step === "check" && cause === undefined) ||
    (step === "rename" && codeOf(cause) === "ENOENT") ||
    (step === "write" && codeOf(cause) === "EEXIST");
  if (isRefused) {
    return false;
  }
  throw cause;
}

export { replaceOwnerIfSync, settleOwnerSync };
