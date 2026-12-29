// `bun run fix [FILES]`: Biome's formatting and safe fixes, written to the files named, or to the files this branch
// changed when none is named. Biome's `--write` never ends on some files that do not parse: 2.5.15 and 2.6.12 both
// spin there with the nursery rules on. So every file is first read for syntax by Biome's formatter, which ends on
// any file. A file that does not parse is left as it is and named with where it breaks. The files beside it are
// still written.

import { changedFiles } from "./check-changed.ts";
import { toolCommand } from "./tool-command.ts";

const FLAGS: readonly string[] = ["--colors=off", "--no-errors-on-unmatched", "--files-ignore-unknown=true"];
/** One syntax error as Biome's `github` reporter prints it: a workflow command with the file and the place. */
const SYNTAX =
  /^::error title=parse,file=(?<file>.+),line=(?<line>\d+),endLine=\d+,col=(?<column>\d+),endColumn=\d+::(?<message>.*)$/u;

/** One place where a file does not parse. */
interface Fault {
  /** The file's absolute path. */
  readonly file: string;
  readonly place: string;
  readonly message: string;
}

/** What reading the files for syntax gave: Biome's exit, 0 or 1 when it read them, and what it said if it did not. */
interface SyntaxRead {
  readonly exit: number;
  readonly said: string;
  readonly faults: readonly Fault[];
}

/** Where `files` do not parse. */
async function syntaxOf(files: readonly string[]): Promise<SyntaxRead> {
  const format = ["format", "--reporter=github", "--max-diagnostics=none", ...FLAGS, "--", ...files];
  const read = Bun.spawn([...toolCommand("biome", ...format)], { stdout: "pipe", stderr: "pipe" });
  const [printed, said, exit] = await Promise.all([
    new Response(read.stdout).text(),
    new Response(read.stderr).text(),
    read.exited,
  ]);
  const faults = printed.split("\n").flatMap((line): Fault[] => {
    const found = SYNTAX.exec(line)?.groups;
    if (found === undefined) {
      return [];
    }
    const { file = "", line: row = "", column = "", message = "" } = found;
    return [{ file, place: `${row}:${column}`, message }];
  });
  return { exit, said, faults };
}

/** Says why `left` were not written, after each place they break at. */
function sayLeft(faults: readonly Fault[], left: readonly string[]): void {
  for (const { file, place, message } of faults) {
    console.error(`${file}:${place} ${message}`);
  }
  console.error(
    `fix: not written, because of the syntax errors above: ${left.join(", ")}. ` +
      "Biome's --write never ends on some files that do not parse. Mend them and run `bun run fix` again.",
  );
}

/** Writes Biome's fixes to `files`, absolute paths of files or folders, and gives the exit of the command. */
async function fix(files: readonly string[]): Promise<number> {
  const { exit: readExit, said, faults } = await syntaxOf(files);
  if (readExit > 1) {
    console.error(said.trim());
    console.error("fix: Biome did not read the files for syntax, so nothing was written.");
    return readExit;
  }
  // A folder that holds a broken file is left whole: nothing names the files in it one by one.
  const isBroken = (file: string): boolean =>
    faults.some((fault) => fault.file === file || fault.file.startsWith(`${file}/`));
  const whole = files.filter((file) => !isBroken(file));
  let exit = 0;
  if (whole.length > 0) {
    const write = toolCommand("biome", "check", "--write", ...FLAGS, "--", ...whole);
    exit = await Bun.spawn([...write], { stdio: ["ignore", "inherit", "inherit"] }).exited;
  }
  if (faults.length === 0) {
    return exit;
  }
  sayLeft(faults, files.filter(isBroken));
  return Math.max(exit, 1);
}

/** The files this branch changed that are still there, as absolute paths. */
async function changedHere(root: string): Promise<string[]> {
  const changed = changedFiles(root);
  const found = await Promise.all(changed.map((path) => Bun.file(`${root}/${path}`).exists()));
  return changed.filter((_, index) => found[index]).map((path) => `${root}/${path}`);
}

if (Bun.main === import.meta.path) {
  const root = Bun.fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/u, "");
  // A name is read from the folder the command runs in, as Biome reads it.
  let files: string[] = Bun.argv.slice(2).map((file) => Bun.fileURLToPath(Bun.pathToFileURL(file)));
  if (files.length === 0) {
    files = await changedHere(root);
  }
  if (files.length === 0) {
    console.log("fix: no file is named, and none has changed since main.");
  } else {
    process.exitCode = await fix(files);
  }
}
