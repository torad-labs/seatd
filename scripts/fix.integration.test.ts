import { expect, setDefaultTimeout, test } from "bun:test";
import { linkNodeModules, runToEnd, withTree } from "./_temp-tree.ts";
import { TEST_TIMEOUT_MS } from "./test-timeout.ts";

/**
 * `bun run fix`, run as a person runs it, with the Biome this checkout installed and the project's own config, on
 * files written under /tmp.
 */

setDefaultTimeout(TEST_TIMEOUT_MS);

const FIX = Bun.fileURLToPath(new URL("fix.ts", import.meta.url));
const CONFIG = Bun.fileURLToPath(new URL("../biome.jsonc", import.meta.url));
const TIDY = "export const seat = 1;\n";
const UNTIDY = "export const  seat = 1;\n";
/** Its second line opens a text that never closes, so nothing after it reads as code. The first is untidy too. */
const BROKEN = "export const  first = 1;\nexport const second = `open;\n";
const WHOLE = "apps/seat/seat.ts";
const CUT = "apps/seat/cut.ts";
/** The broken file with the line and column it breaks at, then what is wrong there. */
const PLACE = /apps\/seat\/cut\.ts:\d+:\d+ \S/u;

interface Fixed {
  readonly exit: number;
  readonly stderr: string;
  /** Each file's text once the command ended. */
  readonly texts: Readonly<Record<string, string>>;
}

/** Runs the command on `named`, in a tree that holds `files`. */
async function fixed(files: Readonly<Record<string, string>>, named: readonly string[]): Promise<Fixed> {
  return await withTree({ ...files, "biome.jsonc": await Bun.file(CONFIG).text() }, async (tree) => {
    await linkNodeModules(tree);
    const { exit, stderr } = await runToEnd(["bun", FIX, ...named], { cwd: tree });
    const texts = await Promise.all(
      Object.keys(files).map(
        async (path): Promise<[string, string]> => [path, await Bun.file(`${tree}/${path}`).text()],
      ),
    );
    return { exit, stderr, texts: Object.fromEntries(texts) };
  });
}

test("a file that parses is written with Biome's fixes", async () => {
  const run = await fixed({ [WHOLE]: UNTIDY }, [WHOLE]);

  expect(run.exit, run.stderr).toBe(0);
  expect(run.texts).toEqual({ [WHOLE]: TIDY });
});

test("a file that does not parse is left as it is and named with where it breaks, and the file beside it is written", async () => {
  const run = await fixed({ [WHOLE]: UNTIDY, [CUT]: BROKEN }, [CUT, WHOLE]);

  expect(run.exit).toBe(1);
  expect(run.texts).toEqual({ [WHOLE]: TIDY, [CUT]: BROKEN });
  expect(run.stderr).toMatch(PLACE);
  expect(run.stderr).toContain("fix: not written, because of the syntax errors above");
});

test("a folder that holds a file that does not parse is left whole, and a file named beside it is written", async () => {
  const beside = "scripts/tool.ts";
  const run = await fixed({ [WHOLE]: UNTIDY, [CUT]: BROKEN, [beside]: UNTIDY }, ["apps", beside]);

  expect(run.exit).toBe(1);
  expect(run.texts).toEqual({ [WHOLE]: UNTIDY, [CUT]: BROKEN, [beside]: TIDY });
  expect(run.stderr).toContain("/apps.");
});
