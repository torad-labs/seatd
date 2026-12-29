// What the integration tests of the rules `bun run check` holds share: a tree written under /tmp, and each of
// the check's tools run over it the way the check runs them.
import { linkNodeModules, runToEnd, withTree } from "../_temp-tree.ts";
import { toolCommand } from "../tool-command.ts";

const REPO = Bun.fileURLToPath(new URL("../..", import.meta.url));

interface Finding {
  readonly ruleId: string;
  /** The path inside the tree, as the test wrote it. */
  readonly file: string;
  /** 1-based. */
  readonly line: number;
}

/** `inspect` run on a tree of `files` under /tmp, given its path with a trailing slash, as these tools join it. */
function inTree<T>(
  files: Readonly<Record<string, string>>,
  inspect: (tree: string) => Promise<T>,
): Promise<T> {
  return withTree(files, (tree) => inspect(`${tree}/`));
}

/** A path ast-grep reported, as the tree's own path when it is inside the tree. */
function insideTree(tree: string, file: string): string {
  if (file.startsWith(tree)) {
    return file.slice(tree.length);
  }
  return file;
}

/** Orders two violations by importing file, then by the rule broken. */
function byFileThenRule(
  [leftFrom, leftRule]: readonly [from: string, rule: string],
  [rightFrom, rightRule]: readonly [from: string, rule: string],
): number {
  return leftFrom.localeCompare(rightFrom) || leftRule.localeCompare(rightRule);
}

/** A rule, the lines that show what it reports, the files it covers and those it leaves out. */
interface RuleScope {
  readonly ruleId: string;
  readonly cases: readonly SourceLine[];
  readonly covered: readonly string[];
  readonly left: readonly string[];
}

/** The lines each file holds that a rule reports, by file. */
type LinesByFile = Readonly<Record<string, readonly number[]>>;

/** A line of a source file a test writes, and how many times the rule under test reports it. */
export interface SourceLine {
  readonly code: string;
  readonly reports?: number;
}

/** Each test of a rule is judged by one line of a file at a time, so a file is written a line at a time. */
export function sourceOf(lines: readonly SourceLine[]): string {
  return [...lines.map((line) => line.code), ""].join("\n");
}

/** The 1-based line of each report the rule is expected to make, a line once for each report. */
export function expectedLinesOf(lines: readonly SourceLine[]): number[] {
  return lines.flatMap((line, index) => Array.from({ length: line.reports ?? 0 }, () => index + 1));
}

/** A feature folder of the daemon, where the naming and shape rules apply. */
export const FEATURE = "apps/daemon/src/features/widgets";

/** Runs ast-grep with the repository's own rules over a tree, from the repository, as check does. */
export function astGrepFindings(files: Readonly<Record<string, string>>): Promise<Finding[]> {
  const sgconfig = {
    "sgconfig.yml": `ruleDirs: [${REPO}ast-grep/rules]\nutilDirs: [${REPO}ast-grep/utils]\n`,
  };
  return inTree({ ...files, ...sgconfig }, async (tree) => {
    const run = await runToEnd(
      toolCommand("ast-grep", "scan", "--config", `${tree}sgconfig.yml`, "--json=compact", tree),
      { cwd: REPO },
    );
    if (!run.stdout.trimStart().startsWith("[")) {
      throw new Error(`ast-grep did not report: ${run.stderr}`);
    }
    const reported: ReadonlyArray<{
      readonly ruleId: string;
      readonly file: string;
      readonly range: { readonly start: { readonly line: number } };
    }> = JSON.parse(run.stdout);
    return reported.map((finding) => ({
      ruleId: finding.ruleId,
      file: insideTree(tree, finding.file),
      line: finding.range.start.line + 1,
    }));
  });
}

/** The files a rule reports, sorted, each once. */
export function filesReportedBy(findings: readonly Finding[], ruleIds: readonly string[]): string[] {
  const files = findings.filter((finding) => ruleIds.includes(finding.ruleId)).map((finding) => finding.file);
  return [...new Set(files)].sort();
}

/** The lines of one file a rule reports, in order. */
export function linesReportedBy(
  findings: readonly Finding[],
  { ruleId, file }: { readonly ruleId: string; readonly file: string },
): number[] {
  return findings
    .filter((finding) => finding.ruleId === ruleId && finding.file === file)
    .map((finding) => finding.line)
    .sort((left, right) => left - right);
}

/** The lines the rule reports, and those it should: what `cases` say in each file it covers, none in the others. */
export async function ruleScope({ ruleId, cases, covered, left }: RuleScope): Promise<{
  readonly reported: LinesByFile;
  readonly expected: LinesByFile;
}> {
  const sample = sourceOf(cases);
  const files = [...covered, ...left];
  const findings = await astGrepFindings(Object.fromEntries(files.map((file) => [file, sample])));
  const reported = Object.fromEntries(
    files.map((file) => [file, linesReportedBy(findings, { ruleId, file })]),
  );
  const expected = Object.fromEntries([
    ...covered.map((file) => [file, expectedLinesOf(cases)]),
    ...left.map((file) => [file, []]),
  ]);
  return { reported, expected };
}

/**
 * Runs dependency-cruiser with the repository's config over one folder of a tree, from the tree, as
 * check runs it from the repository. Each violation is its importing file and the rule it broke, sorted.
 */
export function dependencyViolations(
  files: Readonly<Record<string, string>>,
  folder: string,
): Promise<Array<readonly [from: string, rule: string]>> {
  const tsconfig = {
    "tsconfig.json": '{ "compilerOptions": { "module": "Preserve", "moduleResolution": "Bundler" } }\n',
  };
  return inTree({ ...files, ...tsconfig }, async (tree) => {
    await linkNodeModules(tree);
    const run = await runToEnd(
      toolCommand("depcruise", "--config", `${REPO}.dependency-cruiser.mjs`, "--output-type", "json", folder),
      { cwd: tree },
    );
    if (!run.stdout.trimStart().startsWith("{")) {
      throw new Error(`dependency-cruiser did not report: ${run.stderr}`);
    }
    const report: {
      readonly summary: {
        readonly violations: ReadonlyArray<{
          readonly from: string;
          readonly rule: { readonly name: string };
        }>;
      };
    } = JSON.parse(run.stdout);
    return report.summary.violations
      .map((violation) => [violation.from, violation.rule.name] as const)
      .sort(byFileThenRule);
  });
}

/** Read each category's files from the same run of Biome over the fixture tree. */
export async function biomeReports(
  files: Readonly<Record<string, string>>,
): Promise<(category: string) => string[]> {
  const config = { "biome.jsonc": await Bun.file(`${REPO}biome.jsonc`).text() };
  return inTree({ ...files, ...config }, async (tree) => {
    await linkNodeModules(tree);
    const run = await runToEnd(toolCommand("biome", "lint", "--reporter=json", "."), { cwd: tree });
    if (!run.stdout.trimStart().startsWith("{")) {
      throw new Error(`Biome did not report: ${run.stderr}`);
    }
    const report: {
      readonly diagnostics: ReadonlyArray<{
        readonly category: string;
        readonly location: { readonly path: string };
      }>;
    } = JSON.parse(run.stdout);
    return (category: string): string[] => {
      const paths = report.diagnostics
        .filter((diagnostic) => diagnostic.category === category)
        .map((diagnostic) => diagnostic.location.path);
      return [...new Set(paths)].sort();
    };
  });
}
