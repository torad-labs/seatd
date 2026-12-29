import { rmSync } from "node:fs";
import type { AttachedFile } from "../../acp/agy-connection.types.ts";
import { writePrivateFileSync } from "./replace-file.adapter.ts";

/*
 * The files a person attached to a session's messages, each kept owner-only under a random name in a folder of that
 * session's own, for its agent to read by path.
 */

/** The first word of a media type's kind, as in `application/pdf` or `image/svg+xml`: all of it a path may take. */
const MEDIA_KIND = /^[a-z]+\/(?<kind>[a-z0-9]+)/u;

/** Writes the file into `dir`, which is made as needed; its path. */
function saveAttachedSync(dir: string, { mediaType, base64 }: AttachedFile): string {
  const kind = MEDIA_KIND.exec(mediaType)?.groups?.kind ?? "bin";
  const path = `${dir}/${crypto.randomUUID()}.${kind}`;
  writePrivateFileSync(path, Uint8Array.fromBase64(base64));
  return path;
}

function removeAttachedSync(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

export { removeAttachedSync, saveAttachedSync };
