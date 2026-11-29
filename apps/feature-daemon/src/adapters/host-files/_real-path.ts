import { realpathSync } from "node:fs";

/**
 * A folder as the system names a process's working folder, every link followed: a program's getcwd() gives this, so a
 * folder under /tmp is /private/tmp/… on macOS, where /tmp is a link. A test helper, here because only this folder's
 * helpers may reach node:fs.
 */
export function realPathOf(path: string): string {
  return realpathSync(path);
}
