import { replacePrivateFile, writePrivateFile } from "@seatd/host/files/private-file";

/*
 * Files the pipe hands to AGY: what a person attached to a message, and the text left in AGY's editor.
 */

const PRIVATE = 0o600;

/** Puts a file a person attached at `path`, a name nothing has yet. */
function keepAttached(path: string, base64: string): boolean {
  const unique = crypto.randomUUID();
  return writePrivateFile(path, Uint8Array.fromBase64(base64), { mode: PRIVATE, unique }).ok;
}

/** Leaves `text` in the file AGY opened in its editor program. */
function leaveDraft(path: string, text: string): void {
  const written = replacePrivateFile(path, new TextEncoder().encode(text), {
    mode: PRIVATE,
    unique: crypto.randomUUID(),
  });
  if (!written.ok) {
    throw new Error("the text could not be left for AGY", { cause: written.error.cause });
  }
}

export { keepAttached, leaveDraft };
