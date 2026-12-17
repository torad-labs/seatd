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
 * Why the Bun running this script may not build or check the tree at `root` (ending in a slash), or undefined when it
 * is the Bun the tree pins.
 */
async function unpinnedBunOf(root: string): Promise<string | undefined> {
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
  return `this is Bun ${Bun.version} (${process.execPath}), and ${file} pins Bun ${pin}: run it on the pinned Bun, as mise gives it in this tree or scripts/build-pinned.sh fetches it`;
}

/** Whether this is the pinned Bun for the tree at `root`; when it is not, says why `what` refuses to run. */
async function isOnPinnedBun(root: string, what: string): Promise<boolean> {
  const unpinned = await unpinnedBunOf(root);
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
