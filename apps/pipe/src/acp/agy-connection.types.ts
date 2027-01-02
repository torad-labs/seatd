/*
 * What the session gives `agy` and takes from it: one conversation, and whichever process of `agy`'s runs it. How the
 * two speak is the adapter's.
 */

/** A file the person attached, as Desktop sends it. */
interface AttachedFile {
  readonly mediaType: string;
  readonly base64: string;
}

export type { AttachedFile };
