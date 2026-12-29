// A compiled seatd program started under the name `node` or `bun` is Bun, not seatd. Bun gives every program it
// starts a `node` when their PATH has none: one link for each Bun revision, `/tmp/bun-node-<revision>/node`, to
// whichever Bun made it first, wherever TMPDIR points. A compiled program is a Bun too, and one acting as Bun
// (BUN_BE_BUN, as the program compiler starts its own executable to construct a plan) can be the one that makes the
// link. Whatever then runs `node` through it starts a seatd program, which answered with seatd's own usage where a
// script was to run. scripts/build-compile.ts puts this module first in every executable it compiles, so it runs before
// anything of the program, and only in a compiled one: from source the program's name is already Bun's.
//
// The program becomes Bun by starting itself again as Bun, under the name it was started by, since Bun acts as Node
// only by that name. It passes on the signals a supervisor sends it and ends as that Bun ends. What the Bun starts in
// turn inherits BUN_BE_BUN as with any Bun started so: a compiled seatd program among them would be Bun too.
const BUN_NAMES: ReadonlySet<string> = new Set(["node", "bun"]);
const BUN_MODE = "BUN_BE_BUN";
const PASSED_ON = ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"] as const;
const ARGV_OFFSET = 2;

const startedAs = process.argv0.slice(process.argv0.lastIndexOf("/") + 1);
if (BUN_NAMES.has(startedAs)) {
  const bun = Bun.spawn([process.execPath, ...process.argv.slice(ARGV_OFFSET)], {
    argv0: process.argv0,
    env: { ...process.env, [BUN_MODE]: "1" },
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  for (const signal of PASSED_ON) {
    process.on(signal, (): void => bun.kill(signal));
  }
  process.exit(await bun.exited);
}
