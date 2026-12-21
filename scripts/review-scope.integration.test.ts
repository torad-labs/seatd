import { expect, setDefaultTimeout, test } from "bun:test";
import { setUpGit, withTree } from "./_temp-tree.ts";
import { commitOnMain } from "./lint-scope/_lint-scope-tree.ts";
import { biomeScope } from "./lint-scope/lint-scope.ts";
import { reviewScope } from "./review-scope.ts";
import { TEST_TIMEOUT_MS } from "./test-timeout.ts";

setDefaultTimeout(TEST_TIMEOUT_MS);

const shape = "packages/a/src/shape.ts";
const barrel = "packages/a/src/index.ts";
const caller = "apps/b/src/make.ts";
const unit = "apps/b/src/make.test.ts";
const other = "apps/b/src/other.test.ts";
const script = "scripts/run.ts";
const tree = {
  [shape]: 'export type Shape = "round";',
  [barrel]: 'export type { Shape } from "./shape.ts";',
  [caller]:
    'import type { Shape } from "../../../packages/a/src/index.ts"; export const made: Shape = "round";',
  [script]: 'export { made } from "../apps/b/src/make.ts";',
  [unit]: 'import { made } from "./make.ts";',
  [other]: "export const other = true;",
  "apps/b/e2e/make.e2e.test.ts": 'import { made } from "../src/make.ts";',
  "apps/b/src/make.integration.test.ts": 'import { made } from "./make.ts";',
};

async function candidate(
  change: (root: string) => Promise<unknown>,
): Promise<ReturnType<typeof reviewScope>> {
  return await withTree(tree, async (root) => {
    await commitOnMain(root);
    await setUpGit(root, "checkout", "-qb", "topic");
    await change(root);
    await setUpGit(root, "add", "-A");
    await setUpGit(root, "commit", "-qm", "candidate");
    return reviewScope(await biomeScope(root));
  });
}

test("the candidate reaches type-only callers across a re-export but runs only their unit tests", async () => {
  const scope = await candidate((root) => Bun.write(`${root}/${shape}`, 'export type Shape = "square";'));
  if (scope.kind !== "affected") {
    throw new Error(JSON.stringify(scope));
  }
  expect(scope.units).toEqual([unit]);
  expect(scope.paths).toContain(script);
  expect(scope.paths).not.toContain(other);
  expect(new Set(scope.workspaces)).toEqual(new Set(["packages/a", "apps/b", "."]));
});

test("editing a unit file does not select other tests of the same module", async () => {
  const scope = await candidate((root) => Bun.write(`${root}/${unit}`, `${tree[unit]}\n`));
  expect(scope).toEqual({ kind: "affected", paths: [unit], workspaces: ["apps/b"], units: [unit] });
});

test("prose alone needs only the documentation check", async () => {
  expect(await candidate((root) => Bun.write(`${root}/README.md`, "# example\n"))).toEqual({ kind: "prose" });
});

test("changing a tool alongside a unit file cannot masquerade as a reached tool", async () => {
  const scope = await candidate(async (root) => {
    await Bun.write(`${root}/${unit}`, `${tree[unit]}\n`);
    await Bun.write(`${root}/${script}`, `${tree[script]}\n`);
  });
  expect(scope.kind).toBe("all");
});

test("editing an integration or e2e test alone runs scoped static checks without unrelated unit suites", async () => {
  const e2e = "apps/b/e2e/make.e2e.test.ts";
  const scope = await candidate((root) => Bun.write(`${root}/${e2e}`, `${tree[e2e]}\n`));
  expect(scope).toEqual({ kind: "affected", paths: [e2e], workspaces: ["apps/b"], units: [] });
});

test("a source without known unit coverage keeps the whole gate", async () => {
  const scope = await candidate((root) => Bun.write(`${root}/apps/b/src/alone.ts`, "export const x = 1;"));
  expect(scope.kind).toBe("all");
});

test("unknown history, global types, settings, deletions and renames never narrow the gate", async () => {
  const missing = await withTree(tree, async (root) => reviewScope(await biomeScope(root)));
  expect(missing.kind).toBe("all");
  const augmentation = await candidate((root) =>
    Bun.write(`${root}/${shape}`, "declare global { var active: true; }"),
  );
  expect(augmentation.kind).toBe("all");
  const settings = await candidate((root) => Bun.write(`${root}/tsconfig.json`, "{}"));
  expect(settings.kind).toBe("all");
  const deleted = await candidate((root) => setUpGit(root, "rm", unit));
  expect(deleted.kind).toBe("all");
  const moved = await candidate((root) => setUpGit(root, "mv", unit, "apps/b/src/new.test.ts"));
  expect(moved.kind).toBe("all");
});
