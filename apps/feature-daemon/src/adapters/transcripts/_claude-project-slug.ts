import { realpathSync } from "node:fs";

/**
 * The folder Claude Code files a working folder's sessions under: the folder it runs in as getcwd() names it, every
 * link followed, with every character that is not a letter or digit a dash. On macOS /tmp and /var are links into
 * /private, so a session started in /tmp/x is filed under -private-tmp-x, as Claude Code's own folders on a Mac are.
 * A test helper: the real path needs node:fs, which only this folder's helpers may reach.
 */
export function claudeProjectSlug(workDir: string): string {
  return realpathSync(workDir).replace(/[^A-Za-z0-9]/gu, "-");
}
