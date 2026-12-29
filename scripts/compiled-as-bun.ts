// A compiled seatd program started under the name `node` or `bun` is Bun, not seatd. Bun gives every program it
// starts a `node` when their PATH has none: one link for each Bun revision, `/tmp/bun-node-<revision>/node`, to
// whichever Bun made it first, wherever TMPDIR points. A compiled program is a Bun too, and one acting as Bun
// (BUN_BE_BUN, as the program compiler starts its own executable to construct a plan) can be the one that makes the
// link. Whatever then runs `node` through it starts a seatd program, which answered with seatd's own usage where a
// script was to run. scripts/build-compile.ts puts this module first in every executable it compiles, so it runs before
// anything of the program, and only in a compiled one: from source the program's name is already Bun's.
//
// The program becomes Bun by replacing itself with itself as Bun, under the name it was started by, since Bun acts
// as Node only by that name. It is the same process from then on: a signal sent to it reaches the script, and it ends
// as the script ends, with nothing in between to pass either on. What the Bun starts in turn inherits BUN_BE_BUN as
// with any Bun started so: a compiled seatd program among them would be Bun too.
const BUN_NAMES: ReadonlySet<string> = new Set(["node", "bun"]);
const BUN_MODE = "BUN_BE_BUN";
const ARGV_OFFSET = 2;

const startedAs = process.argv0.slice(process.argv0.lastIndexOf("/") + 1);
if (BUN_NAMES.has(startedAs)) {
  process.execve?.(process.execPath, [process.argv0, ...process.argv.slice(ARGV_OFFSET)], {
    ...process.env,
    [BUN_MODE]: "1",
  });
}
