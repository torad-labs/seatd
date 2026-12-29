// When PATH lacks node, Bun shares a node symlink per revision. It can point to a compiled seatd
// running as Bun. Re-exec in place to preserve the PID, signals and argv0 (which selects Node mode).
// Child processes inherit BUN_BE_BUN, including any compiled seatd they start.
const BUN_MODE = "BUN_BE_BUN";
const ARGV_OFFSET = 2;

const startedAs = process.argv0.slice(process.argv0.lastIndexOf("/") + 1);
if (startedAs === "node" || startedAs === "bun") {
  process.execve?.(process.execPath, [process.argv0, ...process.argv.slice(ARGV_OFFSET)], {
    ...process.env,
    [BUN_MODE]: "1",
  });
}
