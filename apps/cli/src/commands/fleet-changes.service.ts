import type { FleetSnapshot } from "@seatd/protocol/fleet";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { FleetObjects, worktreeRoot } from "../adapters/host-files/fleet-changes.adapter.ts";
import type { CommandContext } from "../cli/command-context.types.ts";
import { EXIT_CODE } from "../cli/exit-codes.policy.ts";
import { type Printable, reportFailure, reportSuccess, viewOf } from "../cli/report.service.ts";
import { escapeControls } from "../cli/terminal-safe.policy.ts";
import { toned } from "../style/paint.policy.ts";
import { groupChanges, prefixesOf, reportedWork } from "./fleet-changes.policy.ts";

type Group = ReturnType<typeof groupChanges>["groups"][number];
type Inspection = Awaited<ReturnType<FleetObjects["inspect"]>>;
type Commit = Group & Inspection;

interface RepoError extends JsonObject {
  readonly repo: string;
  readonly reason: string;
}

interface Changes extends JsonObject {
  commits: Commit[];
  stats: Inspection["stats"];
  omitted: ReturnType<typeof groupChanges>["omitted"];
  errors: RepoError[];
}

interface Options {
  readonly tasks: FleetSnapshot["tasks"];
  readonly repos: readonly string[];
  readonly shouldDiff: boolean;
}

function reasonOf(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

// Start the next Git reader only when the previous one has finished. A full worklist
// shouldn't fan out into dozens of simultaneous diff processes.
function* reads<T, U>(rows: Iterable<T>, read: (row: T) => Promise<U>): Generator<Promise<U>, void, void> {
  for (const row of rows) {
    yield read(row);
  }
}

async function collect(options: Options, cwd: string): Promise<Changes> {
  const reports = reportedWork(options.tasks);
  const prefixes = prefixesOf(reports);
  using reader = new FleetObjects();
  const objects = new Map<string, string[]>();
  const errors: RepoError[] = [];
  const seen = new Set<string>();
  const roots = reads(new Set(options.repos), async (path) => {
    let repo = path;
    try {
      repo = worktreeRoot(path, cwd);
      if (seen.has(repo)) {
        return { repo, ids: [] };
      }
      seen.add(repo);
      return { repo, ids: await reader.matches(repo, prefixes) };
    } catch (error) {
      return { repo, reason: `cannot read Git root: ${reasonOf(error)}` };
    }
  });
  for await (const root of roots) {
    if (root.reason === undefined) {
      for (const id of root.ids) {
        const repos = objects.get(id) ?? [];
        repos.push(root.repo);
        objects.set(id, repos);
      }
    } else {
      errors.push({ repo: root.repo, reason: root.reason });
    }
  }
  const { groups, omitted } = groupChanges(reports, objects);
  const commits: Commit[] = [];
  const stats = { files: 0, insertions: 0, deletions: 0, binaryFiles: 0 };
  const results = reads(groups, async (group) => {
    try {
      const inspected = await reader.inspect(group.commit, options.shouldDiff);
      return { group, inspected };
    } catch (error) {
      return { group, reason: reasonOf(error) };
    }
  });
  for await (const result of results) {
    const { group, inspected, reason } = result;
    if (reason === undefined) {
      commits.push({ ...group, ...inspected });
      stats.files += inspected.stats.files;
      stats.insertions += inspected.stats.insertions;
      stats.deletions += inspected.stats.deletions;
      stats.binaryFiles += inspected.stats.binaryFiles;
    } else {
      omitted.push(...group.tasks.map((task) => ({ ...task, reason })));
    }
  }
  return { commits, stats, omitted, errors };
}

function totals(stats: Changes["stats"]): string {
  let binary = "";
  if (stats.binaryFiles > 0) {
    binary = `  ${stats.binaryFiles} binary`;
  }
  return `${stats.files} files  +${stats.insertions} -${stats.deletions}${binary}`;
}

function quoted(value: string): string {
  return escapeControls(JSON.stringify(value));
}

function patchLines(change: Commit): Printable[] {
  if (change.diffError !== undefined) {
    return [[toned("warn", "Diff unavailable"), `  ${change.diffError}`]];
  }
  if (change.diff === undefined) {
    return [];
  }
  const lines: Printable[] = [escapeControls(change.diff)];
  if (change.isDiffTruncated === true) {
    lines.push([toned("warn", "Diff truncated")]);
  }
  return lines;
}

function linesOf(changes: Changes): Printable[] {
  const { commits, stats, omitted, errors } = changes;
  const lines: Printable[] = [
    [toned("heading", "Changes"), `  ${commits.length} commits  ${totals(stats)}  ${omitted.length} omitted`],
  ];
  for (const { repo, reason } of errors) {
    lines.push([toned("bad", "Repository unavailable"), `  ${quoted(repo)}  ${quoted(reason)}`]);
  }
  for (const { id, attempt, artifact, reason } of omitted) {
    lines.push([toned("warn", "Omitted"), `  ${id}#${attempt}  ${quoted(artifact ?? "")}  ${reason}`]);
  }
  if (commits.length === 0 && omitted.length === 0) {
    lines.push("No visible reported or verified work.");
  }
  for (const change of commits) {
    lines.push(`commit ${change.commit}`, ...change.repos.map((repo) => `  ${quoted(repo)}`));
    for (const task of change.tasks) {
      lines.push([
        "  ",
        toned("name", `${task.id}#${task.attempt}`),
        `  ${task.state}  ${quoted(task.seat)}`,
      ]);
    }
    lines.push(`  ${totals(change.stats)}`);
    for (const path of change.files) {
      lines.push(`    ${quoted(path)}`);
    }
    lines.push(...patchLines(change));
  }
  return lines;
}

export async function showChanges(options: Options, context: CommandContext): Promise<number> {
  const { report } = context;
  let wire: Changes;
  try {
    wire = await collect(options, context.environment.cwd);
  } catch (error) {
    return reportFailure(report, {
      failure: { error: "CHANGES_FAILED", exitCode: EXIT_CODE.refused, reason: reasonOf(error) },
    });
  }
  if (report.isJson) {
    return reportSuccess(report, viewOf({ wire, out: [] }));
  }
  return reportSuccess(report, viewOf({ wire, out: linesOf(wire) }));
}
