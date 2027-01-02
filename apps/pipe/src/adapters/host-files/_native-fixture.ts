import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function temporary(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

/** The environment of a program whose home, and whose folder for sockets, is `root`. */
function homeEnv(root: string): Record<string, string> {
  return Object.fromEntries([
    ["HOME", root],
    ["XDG_RUNTIME_DIR", root],
    ["PATH", Bun.env.PATH ?? "/usr/bin:/bin"],
  ]);
}

const fixture: {
  existsSync: typeof existsSync;
  join: typeof join;
  mkdirSync: typeof mkdirSync;
  readdirSync: typeof readdirSync;
  readFileSync: typeof readFileSync;
  rmSync: typeof rmSync;
  symlinkSync: typeof symlinkSync;
  temporary: typeof temporary;
  writeFileSync: typeof writeFileSync;
} = { existsSync, join, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, temporary, writeFileSync };

export { fixture, homeEnv };
