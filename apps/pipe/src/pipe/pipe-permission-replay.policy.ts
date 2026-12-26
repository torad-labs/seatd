import type { JsonRecord } from "../acp/acp.types.ts";
import { ADD_DIR_FLAG, collectFlagValues, takeFlagValues } from "../acp/acp-claude-flags.policy.ts";
import { arrayField, parseJsonRecordLine, recordField } from "../acp/acp-json.policy.ts";
import { normalPathOf } from "../acp/acp-permission-rule.policy.ts";
import { permissionScopeOf } from "../acp/acp-permission-scope.policy.ts";

/*
 * The folders a permissions write granted, bound to their real places when the write was taken (#135). A model switch
 * replays the write to the next program, which binds each folder again; a folder whose real place has moved since, or
 * cannot be known, is left out of the replayed write, so a link retargeted after Desktop's grant grants nothing until
 * Desktop grants it again. The folders the session was launched with (`--add-dir`) are bound at the first write
 * taken, as the translator binds them, and kept through every later write; one that has moved is left out of the next
 * program's arguments.
 */

type RealPlaceOf = ((path: string) => string | undefined) | undefined;

interface FolderBinding {
  /** The write as it was taken. */
  readonly line: string;
  /** Each folder the write granted, as it spells it, and its real place then. */
  readonly places: ReadonlyMap<string, string | undefined>;
  /** Each absolute folder the session was launched with, lexically normal, and its real place then. */
  readonly launchPlaces: ReadonlyMap<string, string | undefined>;
}

interface PermissionsWrite {
  readonly whole: JsonRecord;
  readonly request: JsonRecord;
  readonly settings: JsonRecord;
  readonly permissions: JsonRecord;
}

/** The write's parts down to its permissions, or undefined when `line` is no permissions write. */
function permissionsWriteOf(line: string): PermissionsWrite | undefined {
  const whole = parseJsonRecordLine(line);
  const request = recordField(whole, "request");
  const settings = recordField(request, "settings");
  const permissions = recordField(settings, "permissions");
  if (whole === undefined || request === undefined || settings === undefined || permissions === undefined) {
    return undefined;
  }
  return { whole, request, settings, permissions };
}

function realOf(entry: string, home: string | undefined, realPlaceOf: RealPlaceOf): string | undefined {
  const folder = permissionScopeOf({ permissions: { additionalDirectories: [entry] } }, home)?.folders[0];
  if (folder === undefined) {
    return undefined;
  }
  return realPlaceOf?.(folder);
}

function launchPlacesOf(
  args: readonly string[],
  realPlaceOf: RealPlaceOf,
): ReadonlyMap<string, string | undefined> {
  const launchPlaces = new Map<string, string | undefined>();
  for (const folder of collectFlagValues(args).get(ADD_DIR_FLAG) ?? []) {
    if (folder.startsWith("/")) {
      launchPlaces.set(normalPathOf(folder), realPlaceOf?.(normalPathOf(folder)));
    }
  }
  return launchPlaces;
}

/** The folders `line` grants and those `launchArgs` launched the session with, bound now; undefined for any other line. */
function folderBindingOf(
  line: string,
  launch: {
    readonly args: readonly string[];
    readonly home: string | undefined;
    /** The launch folders as an earlier write bound them, kept: a later write grants them nothing anew. */
    readonly bound: ReadonlyMap<string, string | undefined> | undefined;
  },
  realPlaceOf: RealPlaceOf,
): FolderBinding | undefined {
  const { home } = launch;
  const write = permissionsWriteOf(line);
  if (write === undefined) {
    return undefined;
  }
  const places = new Map<string, string | undefined>();
  for (const entry of arrayField(write.permissions, "additionalDirectories")) {
    if (typeof entry === "string") {
      places.set(entry, realOf(entry, home, realPlaceOf));
    }
  }
  return { line, places, launchPlaces: launch.bound ?? launchPlacesOf(launch.args, realPlaceOf) };
}

/** Whether a launch folder may be given the next program: one that grants nothing, or still at its bound place. */
function isLaunchFolderKept(folder: string, binding: FolderBinding, realPlaceOf: RealPlaceOf): boolean {
  if (!folder.startsWith("/")) {
    return true;
  }
  const bound = binding.launchPlaces.get(normalPathOf(folder));
  return bound !== undefined && bound === realPlaceOf?.(normalPathOf(folder));
}

/**
 * `args` for the next program, each `--add-dir` folder that moved since the binding left out, and the rest given as
 * `--add-dir=<folder>`, which every program reads alike. With no binding (no permissions write taken), unchanged.
 */
function launchArgsBoundOf(
  args: readonly string[],
  binding: FolderBinding | undefined,
  realPlaceOf: RealPlaceOf,
): readonly string[] {
  if (binding === undefined) {
    return args;
  }
  const bound: string[] = [];
  let at = 0;
  while (at < args.length) {
    const arg = args[at] ?? "";
    if (arg === ADD_DIR_FLAG || arg.startsWith(`${ADD_DIR_FLAG}=`)) {
      const folders: string[] = [];
      at = takeFlagValues(args, at, folders);
      const kept = folders.filter((folder) => isLaunchFolderKept(folder, binding, realPlaceOf));
      bound.push(...kept.map((folder) => `${ADD_DIR_FLAG}=${folder}`));
    } else {
      bound.push(arg);
      at += 1;
    }
  }
  return bound;
}

/** `line` to replay: a permissions write keeps only the folders still at the real place they were granted for. */
function boundReplayLineOf(
  line: string,
  binding: FolderBinding | undefined,
  context: { readonly home: string | undefined; readonly realPlaceOf: RealPlaceOf },
): string {
  const write = permissionsWriteOf(line);
  const folders = write?.permissions.additionalDirectories;
  if (write === undefined || !Array.isArray(folders)) {
    return line;
  }
  const isStill = (entry: unknown): boolean => {
    if (typeof entry !== "string") {
      return true;
    }
    if (binding?.line !== line) {
      return false;
    }
    const bound = binding.places.get(entry);
    return bound !== undefined && bound === realOf(entry, context.home, context.realPlaceOf);
  };
  const kept = folders.filter(isStill);
  if (kept.length === folders.length) {
    return line;
  }
  const permissions = { ...write.permissions, additionalDirectories: kept };
  const settings = { ...write.settings, permissions };
  return JSON.stringify({ ...write.whole, request: { ...write.request, settings } });
}

/** The first launch as the next program is given it: without a launch folder that moved since it was bound. */
function boundLaunchOf<Initial extends { readonly plainArgs: readonly string[] }>(launch: {
  readonly initial: Initial;
  readonly folderBinding?: FolderBinding | undefined;
  readonly deps: { realPlaceOf?(path: string): string | undefined };
}): Initial {
  const { initial, folderBinding, deps } = launch;
  return { ...initial, plainArgs: launchArgsBoundOf(initial.plainArgs, folderBinding, deps.realPlaceOf) };
}

export type { FolderBinding };
export { boundLaunchOf, boundReplayLineOf, folderBindingOf };
