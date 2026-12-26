import { realPathOf } from "../adapters/host-files/real-path.adapter.ts";
import { isExpectedFsError } from "./acp-error.policy.ts";
import type { WorkFolders } from "./acp-session-deps.types.ts";
import { isWorkspaceTrusted } from "./acp-workspace-trust.adapter.ts";

/* The folders on disk a session can be moved to or given (`acp-session-folders.service.ts`). */

const HOME = /^~(?=\/|$)/u;

interface WorkFolderOptions extends Pick<WorkFolders, "moveSession"> {
  readonly home: string | undefined;
  readonly configDir: string | undefined;
  /** The real path a file of the person's is read at, or none for one in `agy`'s own tree. */
  resolve(path: string): Promise<string | undefined>;
}

async function isFolder(path: string): Promise<boolean> {
  try {
    return (await Bun.file(path).stat()).isDirectory();
  } catch (error: unknown) {
    if (isExpectedFsError(error)) {
      return false;
    }
    throw error;
  }
}

function workFoldersOf(options: WorkFolderOptions): WorkFolders {
  const { home, configDir, resolve } = options;
  return {
    moveSession: options.moveSession,
    find: async (path: string, from: string): Promise<string | undefined> => {
      let named = path.replace(HOME, home ?? "~");
      if (!named.startsWith("/")) {
        named = `${from}/${named}`;
      }
      const real = await realPathOf(named);
      if (real === undefined || !(await isFolder(real))) {
        return undefined;
      }
      return real;
    },
    isTrusted: (folder: string): Promise<boolean> =>
      isWorkspaceTrusted({
        cwd: folder,
        realCwd: folder,
        configDir,
        homeDir: home,
        isProjectTrusted: undefined,
        resolve,
      }),
  };
}

export { workFoldersOf };
