/**
 * Where a `dayFolders` harness files its rollouts, and when a seat's rollout can have been created:
 * the sessions roots a layout names, the window a seat's process start allows, and the walk of the day
 * folders that window reaches (`<root>/YYYY/MM/DD/rollout-<timestamp>-<sessionId>.jsonl`).
 */
import { joinPath, listFolder, resolveFolder, scanFiles } from "./transcript-files.ts";

/** How far a harness's clock may read behind the daemon's when it stamps the session's start. */
const SESSION_START_SKEW_MS = 5000;
/**
 * How long after the daemon stamped the process start a `dayFolders` harness may still be creating the
 * seat's session. A session created later than this in the seat's workDir is a neighbour's.
 */
const SESSION_START_LATENCY_MS = 60_000;
/** A harness names its day folders by its local date; a day's margin covers any offset from UTC. */
const DAY_MS = 86_400_000;
const YEAR_FOLDER = /^\d{4}$/u;
/** The `dayFolders` root segment that stands for every folder there. */
const EVERY_FOLDER = "*";
const MONTH_OR_DAY_FOLDER = /^\d{2}$/u;
/** A rollout is filed under `YYYY/MM/DD`, three folders below its sessions root. */
const DAY_FOLDER_DEPTH = 3;
/** A rollout's path ends in `YYYY/MM/DD/<file>`: four segments below its sessions root. */
const SEGMENTS_BELOW_ROOT = 4;
const ROLLOUT_GLOB = "*/*/*/rollout-*.jsonl";
const DAY_ROLLOUT = /\/\d{4}\/\d{2}\/\d{2}\/rollout-[^/]+\.jsonl$/u;

/** The sessions roots a `dayFolders` layout names. */
interface SessionRoots {
  readonly roots: readonly string[];
}

/** A rollout on disk, with the `YYYY/MM/DD` of the day folder it is filed under. */
interface RolloutFile {
  readonly path: string;
  readonly name: string;
  readonly day: string;
}

/** When a seat's session may have been created, and the day folders that may hold its rollout. */
interface SessionWindow {
  readonly fromMs: number;
  readonly toMs: number;
  readonly fromDay: string;
  readonly toDay: string;
}

/** The year, month and day folders of a sessions root, with the `YYYY[/MM[/DD]]` each one stands for. */
interface DatedFolder {
  readonly path: string;
  readonly dated: string;
}

/** The day folders a walk reaches, from the first to the last. */
interface DayRange {
  readonly fromDay: string;
  readonly toDay: string;
}

function segmentsOf(root: string): string[] {
  return root.split("/").filter((part) => part.length > 0);
}

/** The folders under each of `folders` that one `dayFolders` root segment names. */
function stepInto(folders: readonly string[], segment: string): string[] {
  if (segment === EVERY_FOLDER) {
    return folders.flatMap((folder) => listFolder(folder).map((name) => joinPath(folder, name)));
  }
  return folders.map((folder) => joinPath(folder, segment));
}

/**
 * The folders a `dayFolders` root names under the home folder: each `*` segment stands for every
 * folder there, so a root names as many folders as are on disk at the look.
 */
function sessionRootsOf(homeDir: string, layout: SessionRoots): string[] {
  return layout.roots.flatMap((root) => {
    let start = homeDir;
    if (root.startsWith("/")) {
      start = "/";
    }
    let folders = [start];
    for (const segment of segmentsOf(root)) {
      folders = stepInto(folders, segment);
    }
    return folders;
  });
}

/** The sessions root a rollout is filed under, above its `YYYY/MM/DD` folders. */
function sessionsRootOf(rolloutPath: string): string {
  return rolloutPath.split("/").slice(0, -SEGMENTS_BELOW_ROOT).join("/");
}

/** Whether `path` is a rollout in a day folder of one of the sessions roots a layout names under the home folder. */
function isRolloutOf(layout: SessionRoots, homeDir: string, path: string): boolean {
  if (!DAY_ROLLOUT.test(path)) {
    return false;
  }
  const root = resolveFolder(sessionsRootOf(path));
  return sessionRootsOf(homeDir, layout).some((candidate) => root === resolveFolder(candidate));
}

/** Whether two `dayFolders` roots, as written, name one folder once a `*` segment of either stands for the other's folder there. */
function isSameRootPattern(left: string, right: string): boolean {
  const leftSegments = segmentsOf(left);
  const rightSegments = segmentsOf(right);
  return (
    leftSegments.length === rightSegments.length &&
    leftSegments.every((segment, index) => {
      const other = rightSegments[index];
      return segment === other || segment === EVERY_FOLDER || other === EVERY_FOLDER;
    })
  );
}

function listRollouts(homeDir: string, layout: SessionRoots): string[] {
  return sessionRootsOf(homeDir, layout).flatMap((root) => scanFiles({ cwd: root, pattern: ROLLOUT_GLOB }));
}

/** The `YYYY/MM/DD` of a wall time in UTC, the shape of the day folders. */
function utcDay(wallMs: number): string {
  const date = new Date(wallMs);
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${date.getUTCFullYear()}/${pad(date.getUTCMonth() + 1)}/${pad(date.getUTCDate())}`;
}

/** The creation times a seat's session may have, and the day folders, a day wider each way, that may hold it. */
function sessionWindowOf(seatProcess: { readonly startedAtMs: number }): SessionWindow {
  const fromMs = seatProcess.startedAtMs - SESSION_START_SKEW_MS;
  const toMs = seatProcess.startedAtMs + SESSION_START_LATENCY_MS;
  return { fromMs, toMs, fromDay: utcDay(fromMs - DAY_MS), toDay: utcDay(toMs + DAY_MS) };
}

/** The folders a `YYYY[/MM[/DD]]` folder holds are named by a year at the root and by a month or a day below it. */
function childFolderPattern(parent: DatedFolder): RegExp {
  if (parent.dated.length === 0) {
    return YEAR_FOLDER;
  }
  return MONTH_OR_DAY_FOLDER;
}

/** The `YYYY[/MM[/DD]]` a child folder of `parent` stands for. */
function datedPathOf(parent: DatedFolder, name: string): string {
  if (parent.dated.length === 0) {
    return name;
  }
  return `${parent.dated}/${name}`;
}

/** The dated folders under `parent` within the same part of `fromDay` and `toDay`. */
function datedChildren(parent: DatedFolder, days: DayRange): DatedFolder[] {
  const pattern = childFolderPattern(parent);
  return listFolder(parent.path)
    .filter((name) => pattern.test(name))
    .map((name) => ({ path: joinPath(parent.path, name), dated: datedPathOf(parent, name) }))
    .filter(
      (child) =>
        child.dated >= days.fromDay.slice(0, child.dated.length) &&
        child.dated <= days.toDay.slice(0, child.dated.length),
    );
}

/**
 * The rollouts under one sessions root in the day folders from `fromDay` to `toDay`, walked folder by
 * folder so the days outside them are never listed.
 */
function rolloutsBetween(root: string, days: DayRange): RolloutFile[] {
  let folders: DatedFolder[] = [{ path: root, dated: "" }];
  for (let depth = 0; depth < DAY_FOLDER_DEPTH; depth += 1) {
    folders = folders.flatMap((folder) => datedChildren(folder, days));
  }
  return folders.flatMap((day) =>
    listFolder(day.path)
      .filter((name) => name.startsWith("rollout-") && name.endsWith(".jsonl"))
      .map((name) => ({ path: joinPath(day.path, name), name, day: day.dated })),
  );
}

export type { DayRange, RolloutFile, SessionRoots, SessionWindow };
export {
  isRolloutOf,
  isSameRootPattern,
  listRollouts,
  rolloutsBetween,
  SESSION_START_LATENCY_MS,
  SESSION_START_SKEW_MS,
  sessionRootsOf,
  sessionsRootOf,
  sessionWindowOf,
};
