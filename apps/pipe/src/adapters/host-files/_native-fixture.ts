import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function temporary(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

const fixture: {
  existsSync: typeof existsSync;
  join: typeof join;
  mkdirSync: typeof mkdirSync;
  readdirSync: typeof readdirSync;
  readFileSync: typeof readFileSync;
  rmSync: typeof rmSync;
  temporary: typeof temporary;
  writeFileSync: typeof writeFileSync;
} = { existsSync, join, mkdirSync, readdirSync, readFileSync, rmSync, temporary, writeFileSync };

export { fixture };
