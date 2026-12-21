import type { JsonRecord } from "../acp/acp.types.ts";
import { arrayField, parseJsonRecordLine, recordField } from "../acp/acp-json.policy.ts";
import { permissionScopeOf } from "../acp/acp-permission-scope.policy.ts";

/*
 * The folders a permissions write granted, bound to their real places when the write was taken (#135). A model switch
 * replays the write to the next program, which binds each folder again; a folder whose real place has moved since, or
 * cannot be known, is left out of the replayed write, so a link retargeted after Desktop's grant grants nothing until
 * Desktop grants it again.
 */

type RealPlaceOf = ((path: string) => string | undefined) | undefined;

interface FolderBinding {
  /** The write as it was taken. */
  readonly line: string;
  /** Each folder the write granted, as it spells it, and its real place then. */
  readonly places: ReadonlyMap<string, string | undefined>;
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

/** The folders `line` grants, bound now; undefined when `line` is no permissions write. */
function folderBindingOf(
  line: string,
  home: string | undefined,
  realPlaceOf: RealPlaceOf,
): FolderBinding | undefined {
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
  return { line, places };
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

export type { FolderBinding };
export { boundReplayLineOf, folderBindingOf };
