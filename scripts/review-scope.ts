// Narrow only the candidate check. Release builds and merge CI retain their own full plans.
import type { Environment } from "./environment.ts";
import { BIOME_FLAGS } from "./lint-scope/biome-run.ts";
import { type DrawnScope, drawnScope } from "./lint-scope/drawn-scope.ts";
import { mainBase } from "./lint-scope/main-changes.ts";
import { rootGit } from "./lint-scope/tree-texts.ts";
import { toolCommand } from "./tool-command.ts";

const PROSE =
  /^(?:README|CONTRIBUTING|SECURITY|CLAUDE|CODE_OF_CONDUCT|\.github\/PULL_REQUEST_TEMPLATE|(?:docs|wiki)\/.+)\.md$/u;
const SOURCE = /^(?<workspace>(?:apps|packages)\/[\w-]+)\/(?:src|e2e)\/[\w./-]+\.ts$/u;
const SCRIPT = /^scripts\/[\w./-]+\.ts$/u;
const SLOW = /\.(?:integration|e2e)\.test\.ts$/u;
// Leave room for the environment and tool arguments even on macOS.
const PATH_LIMIT = 131_072;

type ReviewScope =
  | { readonly kind: "all"; readonly why: string }
  | { readonly kind: "prose" }
  | {
      readonly kind: "affected";
      readonly workspaces: readonly string[];
      readonly paths: readonly string[];
      readonly units: readonly string[];
    };

interface Command {
  readonly name: string;
  readonly command: readonly string[];
  afterwards?(): Promise<undefined>;
}

interface Plan {
  readonly independent: readonly Command[];
  readonly tests: readonly Command[];
}

function proseCheck(root: string): Command {
  const git = rootGit(root);
  const base = git && mainBase(git);
  if (base === undefined) {
    throw new Error("pre-review: lost the merge base while checking documentation");
  }
  return { name: "documentation diff", command: ["git", "diff", "--check", base, "--"] };
}

// Inherit the CI program's libraries and settings, not a workspace's different ambient types.
// Explicit files include every caller; tsc follows their imports as usual. Never write the full build cache.
async function typeCheck(project: string, paths: readonly string[]): Promise<Command> {
  const config = `node_modules/seatd-review-${crypto.randomUUID()}.json`;
  await Bun.write(
    config,
    JSON.stringify({
      extends: `../${project}`,
      compilerOptions: { incremental: false },
      files: paths.map((path) => `../${path}`),
      include: [],
    }),
  );
  return {
    name: `tsc (${project})`,
    command: toolCommand("tsc", "--noEmit", "-p", config),
    async afterwards(): Promise<undefined> {
      await Bun.file(config).delete();
    },
  };
}

/** The graph lists changed files first, then their transitive importers, including other workspaces. */
function reviewScope(scope: DrawnScope): ReviewScope {
  if (scope.kind !== "paths") {
    return { kind: "all", why: scope.why };
  }
  const { paths, changed } = scope;
  if (changed < 1 || changed > paths.length) {
    return { kind: "all", why: "no reliable changed paths" };
  }
  if (paths.every((path) => PROSE.test(path))) {
    return { kind: "prose" };
  }
  const workspaces = new Set<string>();
  for (const [index, path] of paths.entries()) {
    const workspace = SOURCE.exec(path)?.groups?.workspace;
    if (workspace !== undefined) {
      workspaces.add(workspace);
    } else if (index >= changed && SCRIPT.test(path)) {
      workspaces.add(".");
    } else if (!PROSE.test(path)) {
      return { kind: "all", why: `non-workspace change or unknown input: ${path}` };
    }
  }
  const sources = paths.filter((path) => !PROSE.test(path));
  if (sources.join("\0").length > PATH_LIMIT) {
    return { kind: "all", why: "affected paths are too long for a command line" };
  }
  const units = sources.filter((path) => path.endsWith(".test.ts") && !SLOW.test(path));
  const isSlowTestsOnly = sources.every((path) => SLOW.test(path));
  if (units.length === 0 && !isSlowTestsOnly) {
    return { kind: "all", why: "no affected unit tests could be identified" };
  }
  return { kind: "affected", workspaces: [...workspaces], paths: sources, units };
}

/** Called after the frozen install: drawing the scope needs the workspace's TypeScript. It is drawn in `env`. */
async function affectedPlan(root: string, env: Environment): Promise<Plan | undefined> {
  const drawn = await drawnScope(root, { env });
  if (drawn.kind === "undrawn") {
    throw new Error(drawn.why);
  }
  const scope = reviewScope(drawn);
  if (scope.kind === "all") {
    console.log(`pre-review: full gate (${scope.why})`);
    return undefined;
  }
  if (scope.kind === "prose") {
    return { independent: [proseCheck(root)], tests: [] };
  }
  const { workspaces, paths, units } = scope;
  console.log(
    `pre-review: ${paths.length} affected files, ${units.length} unit files in ${workspaces.join(", ")}`,
  );
  const independent: Command[] = [
    { name: "biome", command: toolCommand("biome", ...BIOME_FLAGS, "--", ...paths) },
    { name: "ast-grep", command: toolCommand("ast-grep", "scan", ...paths) },
    {
      name: "dependency-cruiser",
      command: toolCommand("depcruise", "--config", ".dependency-cruiser.mjs", ...paths),
    },
    { name: "knip", command: toolCommand("knip", ...workspaces.flatMap((name) => ["--workspace", name])) },
    await typeCheck("tsconfig.json", paths),
  ];
  const packages = paths.filter((path) => path.startsWith("packages/"));
  if (packages.length > 0) {
    independent.push(await typeCheck("packages/tsconfig.json", packages));
  }
  const tests: Command[] = [];
  if (units.length > 0) {
    tests.push({ name: "affected units", command: ["bun", "scripts/pre-review-tests.ts", ...units] });
  }
  return { independent, tests };
}

export { affectedPlan, reviewScope };
