/*
 * A stand-in that writes the argv it was started with, as its launcher executed it, to the file it is
 * given first, and ends at once. It stands for a program a pipe seat's launcher starts, whose argv the
 * test reads to prove what reached it (docs/architecture.md section 3).
 *
 *   _pipe-argv.ts <output file>
 */

const [outPath] = Bun.argv.slice(2);
if (outPath === undefined) {
  process.exit(2);
}
await Bun.write(outPath, JSON.stringify({ argv: Bun.argv.slice(2), pid: process.pid }));
