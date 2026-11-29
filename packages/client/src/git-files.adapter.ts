import type { FileRead, FolderRead, GitFilesPort } from "./git-files.port.ts";

/** What a read that found nothing fails with: no such path, a folder where a file was, a file where a folder was. */
const ABSENT_CODES: ReadonlySet<string> = new Set(["ENOENT", "EISDIR", "ENOTDIR"]);

function isAbsent(error: unknown): boolean {
  return error instanceof Error && "code" in error && ABSENT_CODES.has(String(error.code));
}

/** Reads a seat's folder and its git files with Bun's own file reads, never a git process. */
export const GIT_FILES: GitFilesPort = {
  async folder(path: string): Promise<FolderRead> {
    try {
      if ((await Bun.file(path).stat()).isDirectory()) {
        return "folder";
      }
      return "absent";
    } catch (error) {
      if (isAbsent(error)) {
        return "absent";
      }
      return "unreadable";
    }
  },
  async read(path: string): Promise<FileRead> {
    try {
      return { kind: "text", text: await Bun.file(path).text() };
    } catch (error) {
      if (isAbsent(error)) {
        return { kind: "absent" };
      }
      return { kind: "unreadable" };
    }
  },
};
