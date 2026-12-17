// The Bun this tree pins, read from .tool-versions as scripts/bun-pin.sh reads it, and the refusal the build and the
// check give when another Bun runs them. A compiled seatd carries the Bun that compiled it, and a check proves only
// what it ran on, so both run on the pinned Bun or not at all, and every bun they start is the one running them. The
// shell reader serves the scripts that run before a Bun is there; this one serves the scripts a Bun runs, which may
// have no PATH to find sh's tools on. bun-pin.integration.test.ts holds the two readers to one table.

const COMMENT = /#.*/u;
const BLANKS = /[ \t]+/u;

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

/**
 * What carries a person from a refusal to a run on the pinned Bun: the command that installs it, as CONTRIBUTING.md
 * gives it, and the command that runs `script` with it, where that installer puts it.
 */
function pinnedStepsOf(pin: string, script: string): string {
  return (
    `\n  install Bun ${pin}: curl -fsSL https://bun.sh/install | bash -s "bun-v${pin}"` +
    `\n  then run it on that Bun: ~/.bun/bin/bun ${script}`
  );
}

/**
 * Why the Bun running `script` may not build or check the tree at `root` (ending in a slash), with the steps to the
 * pinned one, or undefined when it is the Bun the tree pins.
 */
async function unpinnedBunOf(root: string, script: string): Promise<string | undefined> {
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
  return `this is Bun ${Bun.version} (${process.execPath}), and ${file} pins Bun ${pin}${pinnedStepsOf(pin, script)}`;
}

/**
 * Whether this is the pinned Bun for the tree at `root`; when it is not, says why `what` (`build` or `check`, run as
 * `scripts/<what>.ts`) refuses to run, and how to run it on the pinned Bun.
 */
async function isOnPinnedBun(root: string, what: string): Promise<boolean> {
  const unpinned = await unpinnedBunOf(root, `scripts/${what}.ts`);
  if (unpinned !== undefined) {
    console.error(`${what} refused: ${unpinned}`);
  }
  return unpinned === undefined;
}

/** How the build and the check exit on a Bun other than the pin: they did nothing. */
const UNPINNED_EXIT = 3;

/**
 * The Bun running this script, which every bun a script starts is: the one the build or the check was let run on,
 * never whichever bun PATH names first.
 */
const RUNNING_BUN: string = process.execPath;

export { bunPinOf, isOnPinnedBun, RUNNING_BUN, UNPINNED_EXIT };
