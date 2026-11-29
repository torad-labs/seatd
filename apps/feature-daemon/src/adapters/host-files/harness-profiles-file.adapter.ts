import type {
  HarnessProfilesFile,
  ProfilesFileRead,
} from "#features/harnesses/harness-profiles-file.port.ts";
import type { AbsolutePath } from "#kernel/absolute-path.ts";

/** No profiles file this daemon reads whole is larger (4 MiB): past it the read is refused, never held in memory. */
const MAX_PROFILES_BYTES = 4_194_304;
const DECODER: TextDecoder = new TextDecoder();

/** The system's code on a failed read, when it gave one. */
function codeOf(readError: unknown): string | undefined {
  if (typeof readError !== "object" || readError === null || !("code" in readError)) {
    return undefined;
  }
  if (typeof readError.code === "string") {
    return readError.code;
  }
  return undefined;
}

function reasonOf(readError: unknown): string {
  if (readError instanceof Error) {
    return readError.message;
  }
  return String(readError);
}

/**
 * The harness profiles file at `path`, read whole each time it is asked, through `Bun.file`, and never
 * more than `MAX_PROFILES_BYTES` of it: a larger file is unreadable. No file there is an absent read.
 * Anything else that stops the read, a folder in the file's place or a file this user may not read, is
 * unreadable, with the system's reason.
 */
export function createHarnessProfilesFile(path: AbsolutePath): HarnessProfilesFile {
  return {
    path,
    read: async (): Promise<ProfilesFileRead> => {
      try {
        const buffer = await Bun.file(path)
          .slice(0, MAX_PROFILES_BYTES + 1)
          .arrayBuffer();
        if (buffer.byteLength > MAX_PROFILES_BYTES) {
          return { kind: "unreadable", reason: `is larger than ${MAX_PROFILES_BYTES} bytes` };
        }
        return { kind: "read", text: DECODER.decode(new Uint8Array(buffer)) };
      } catch (readError) {
        if (codeOf(readError) === "ENOENT") {
          return { kind: "absent" };
        }
        return { kind: "unreadable", reason: reasonOf(readError) };
      }
    },
  };
}
