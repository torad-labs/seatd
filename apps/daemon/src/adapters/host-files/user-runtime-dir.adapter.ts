import { statSync } from "node:fs";

/** Where systemd-logind makes each user's runtime folder, named by the user's id. */
const USER_RUNTIME_PARENT = "/run/user";

/**
 * The runtime folder systemd-logind made for `uid`, when it is a folder that user owns; absent
 * otherwise. The user's systemd listens there, so `systemd-run --user` and `systemctl --user` reach
 * it through `XDG_RUNTIME_DIR` when no bus address is set (docs/agent-integration.md section 10). Looked at
 * synchronously, because the config is loaded before anything is built. `parent` is for tests.
 */
export function findUserRuntimeDir(uid: number, parent: string = USER_RUNTIME_PARENT): string | undefined {
  const folder = `${parent}/${uid}`;
  try {
    const stats = statSync(folder);
    if (stats.isDirectory() && stats.uid === uid) {
      return folder;
    }
    return undefined;
  } catch (error) {
    const isExpectedError =
      error instanceof Error &&
      "code" in error &&
      typeof error.code === "string" &&
      (error.code === "ENOENT" ||
        error.code === "ENOTDIR" ||
        error.code === "EACCES" ||
        error.code === "EPERM" ||
        error.code === "ELOOP" ||
        error.code === "ENAMETOOLONG");
    if (isExpectedError) {
      // No folder, or one this user cannot look at: either way it is not the user's to use.
      return undefined;
    }
    throw error;
  }
}
