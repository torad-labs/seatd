import { expect, setDefaultTimeout, test } from "bun:test";
import { ownSurvivingSelfCommand } from "../apps/pipe/src/adapters/host-files/pipe-self.adapter.ts";
import { withTree } from "./_temp-tree.ts";
import { reachesOwnershipTests } from "./ci-ownership-tests.ts";
import { TEST_TIMEOUT_MS } from "./test-timeout.ts";

setDefaultTimeout(TEST_TIMEOUT_MS);

const ACP = "apps/pipe/src/acp";
const TREE = {
  "apps/pipe/src/main.ts": 'import "./entry.ts";\n',
  "apps/pipe/src/entry.ts": "export const entry = 1;\n",
  [`${ACP}/acp-ownership-named.service.integration.test.ts`]: 'import "./_stage.ts";\n',
  [`${ACP}/_stage.ts`]: 'export { lease } from "../../../../packages/host/src/lease.ts";\n',
  [`${ACP}/acp-carried-matrix.service.integration.test.ts`]: 'import "./carried.ts";\n',
  [`${ACP}/carried.ts`]: "export const carried = 1;\n",
  "packages/host/src/lease.ts": "export const lease = 1;\n",
  [`${ACP}/acp-session.test.ts`]: 'import "./_session.ts";\nimport "./carried.ts";\n',
  [`${ACP}/_session.ts`]: "export const session = 1;\n",
  "apps/web/src/page.ts": "export const page = 1;\n",
};

test("a pull request runs the ownership tests when it changes what they load, the hook they start or every test's settings", async () => {
  const reaching = [
    "packages/host/src/lease.ts",
    `${ACP}/carried.ts`,
    `${ACP}/acp-ownership-named.service.integration.test.ts`,
    "apps/pipe/src/entry.ts",
    "bun.lock",
    "packages/host/package.json",
    ".github/workflows/ci.yml",
  ];
  await withTree(TREE, async (root) => {
    for (const path of reaching) {
      expect(await reachesOwnershipTests(root, ["README.md", path]), path).toBe(true);
    }
    const elsewhere = [
      `${ACP}/_session.ts`,
      `${ACP}/acp-session.test.ts`,
      "apps/web/src/page.ts",
      "README.md",
    ];
    expect(await reachesOwnershipTests(root, elsewhere)).toBe(false);
  });
});

test("in this tree they are reached from the program their scenes start as the hook, and across workspaces", async () => {
  const root = Bun.fileURLToPath(new URL("..", import.meta.url));
  const [hook = ""] = ownSurvivingSelfCommand().leadingArgs;
  for (const path of [
    Bun.resolveSync(hook, root).slice(root.length),
    "apps/pipe/src/pipe-entry.ts",
    "packages/host/src/path-lease.port.ts",
  ]) {
    expect(await reachesOwnershipTests(root, [path]), path).toBe(true);
  }
});
