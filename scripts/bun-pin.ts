// The Bun this tree pins, read from .tool-versions as scripts/bun-pin.sh reads it, and the refusal the build and the
// check give when another Bun runs them. A compiled seatd carries the Bun that compiled it, so the build and the check
// that clears it run on the pinned Bun or not at all, and every bun they start is the one running them. The
// shell reader serves the scripts that run before a Bun is there; this one serves the scripts a Bun runs, which may
// have no PATH to find sh's tools on. bun-pin.integration.test.ts holds the two readers to one table.

const COMMENT = /#.*/u;
const BLANKS = /[ \t]+/u;
/** A word a shell reads back as it is. */
const PLAIN_WORD = /^[\w@%+=:,./-]+$/u;

/** The first version on the bun line of `text`, a .tool-versions file, or undefined when it names none. */
function bunPinOf(text: string): string | undefined {
  for (const line of text.replaceAll("\r", "").split("\n")) {
    const [tool, version] = line.replace(COMMENT, "").trim().split(BLANKS);
    if (tool === "bun" && version !== undefined && version !== "") {
      return version;
    }
  }
  return undefined;
}

/** A word as a shell reads it back: as it is when it holds nothing a shell treats specially, else single-quoted. */
function shellWord(word: string): string {
  if (PLAIN_WORD.test(word)) {
    return word;
  }
  return `'${word.replaceAll("'", `'\\''`)}'`;
}

/**
 * What carries a person from a refusal to a run on the pinned Bun, without touching the Bun they have: the pin is the
 * bun line of `file`, which mise and asdf read, so their version manager installs it and puts it first on PATH in this
 * tree; then the same command, with every argument they gave it.
 */
function pinnedStepsOf(input: {
  readonly pin: string;
  readonly file: string;
  readonly command: readonly string[];
}): string {
  return (
    `\n  the pin is the bun line of ${input.file}: install Bun ${input.pin} with the version manager that reads it` +
    ` (mise install, or asdf install bun ${input.pin})` +
    `\n  then run the same command on it: bun ${input.command.map(shellWord).join(" ")}`
  );
}

/**
 * Why the Bun running `command` (the script and its arguments) may not run on the tree at `root` (ending in a slash),
 * with the steps to the pinned one, or undefined when it is the Bun the tree pins.
 */
async function unpinnedBunOf(root: string, command: readonly string[]): Promise<string | undefined> {
  const file = `${root}.tool-versions`;
  const source = Bun.file(file);
  if (!(await source.exists())) {
    return `no bun pin in ${file}`;
  }
  const pin = bunPinOf(await source.text());
  if (pin === undefined) {
    return `no bun pin in ${file}`;
  }
  if (pin === Bun.version) {
    return undefined;
  }
  return `this is Bun ${Bun.version} (${process.execPath}), and ${file} pins Bun ${pin}${pinnedStepsOf({ pin, file, command })}`;
}

/**
 * Whether this is the pinned Bun for the tree at `root`; when it is not, says why `what` (as `build`, run as
 * `scripts/<what>.ts` with `args`) refuses to run, and how to run the same command on the pinned Bun.
 */
async function isOnPinnedBun(root: string, what: string, args: readonly string[]): Promise<boolean> {
  const unpinned = await unpinnedBunOf(root, [`scripts/${what}.ts`, ...args]);
  if (unpinned !== undefined) {
    console.error(`${what} refused: ${unpinned}`);
  }
  return unpinned === undefined;
}

/** How a script that holds to the pin, as the build does, exits on another Bun: it did nothing. */
const UNPINNED_EXIT = 3;

/**
 * The Bun running this script, which every bun a script starts is: the one the build was let run on, never whichever
 * bun PATH names first.
 */
const RUNNING_BUN: string = process.execPath;

export { bunPinOf, isOnPinnedBun, RUNNING_BUN, UNPINNED_EXIT };
