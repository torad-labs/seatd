import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { withTree } from "../_temp-tree.ts";
import { TEMP_FOLDER } from "../environment.ts";
import { TEST_TIMEOUT_MS } from "../test-timeout.ts";
import { commitOnMain, TREE } from "./_lint-scope-tree.ts";
import { rootGit, withIndexCopy } from "./tree-texts.ts";

/** The copy of a repository's index the lint scope runs git on, in a real git repository written under /tmp. */

setDefaultTimeout(TEST_TIMEOUT_MS);

/** Long past the time a file's removal takes, the clock being the edge. */
const LATER_MS = 50;

describe("withIndexCopy", () => {
  test("keeps the copy until a use that reads it later is done with it", async () => {
    const isThere = await withTree(TREE, async (tree) => {
      await commitOnMain(tree);
      const git = rootGit(tree);
      if (git === undefined) {
        throw new Error("git could not run in the test's tree");
      }
      return await withIndexCopy(git, {
        folder: TEMP_FOLDER,
        use: async (indexFile: string): Promise<boolean> => {
          await Bun.sleep(LATER_MS);
          return await Bun.file(indexFile).exists();
        },
      });
    });

    expect(isThere).toBe(true);
  });
});
