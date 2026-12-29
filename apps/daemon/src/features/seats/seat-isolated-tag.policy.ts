import { parseAbsolutePath } from "#kernel/absolute-path.ts";
import { ISOLATION_PROFILE_NAME, ISOLATION_RESOURCE_ID } from "#kernel/isolation.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import { parseSeatName } from "#kernel/seat-name.ts";
import type { HeldTag } from "./seat.types.ts";
import type { IsolationIdentity } from "./seat-isolation.types.ts";
import type { SeatTag } from "./seat-tag.types.ts";

const KEYS = [
  "kind",
  "version",
  "seat",
  "resourceId",
  "isolationMode",
  "profileName",
  "argv",
  "cwd",
  "remainOnExit",
  "isShell",
];

// A different kind, not an extension of a native tag: an old reader must leave this terminal alone.
function writeIsolatedTag(tag: SeatTag, identity: IsolationIdentity): HeldTag {
  const { profileName } = identity;
  const fields: Record<string, HeldTag> = {
    kind: "isolated",
    version: 1,
    seat: tag.seat,
    resourceId: identity.resourceId,
    isolationMode: identity.isolationMode,
    argv: [...identity.argv],
    cwd: tag.cwd,
    remainOnExit: tag.shouldRemainOnExit === true,
    isShell: tag.isShell,
  };
  if (profileName !== undefined) {
    fields.profileName = profileName;
  }
  return fields;
}

function readIdentity(
  resourceId: string,
  fields: { isolationMode: string; profileName: HeldTag | undefined; argv: readonly unknown[] },
): IsolationIdentity | undefined {
  const { isolationMode, profileName, argv } = fields;
  if (
    !argv.every((arg): arg is string => typeof arg === "string" && !arg.includes("\0")) ||
    argv[0] === undefined ||
    argv[0] === ""
  ) {
    return;
  }
  if (isolationMode === "ephemeral" && profileName === undefined) {
    return { resourceId, isolationMode, argv };
  }
  if (
    isolationMode === "openshell" &&
    typeof profileName === "string" &&
    ISOLATION_PROFILE_NAME.test(profileName)
  ) {
    return { resourceId, isolationMode, argv, profileName };
  }
}
function readIsolatedTag(tag: Readonly<Record<string, HeldTag>>): Result<SeatTag, string> {
  const { resourceId, isShell, remainOnExit, profileName, argv, isolationMode } = tag;
  if (
    tag.version !== 1 ||
    Object.keys(tag).some((key) => !KEYS.includes(key)) ||
    typeof tag.seat !== "string" ||
    typeof tag.cwd !== "string" ||
    typeof isShell !== "boolean" ||
    typeof remainOnExit !== "boolean" ||
    typeof resourceId !== "string" ||
    !ISOLATION_RESOURCE_ID.test(resourceId)
  ) {
    return err("invalid isolated tag");
  }
  const seat = parseSeatName(tag.seat);
  const cwd = parseAbsolutePath(tag.cwd);
  if (!(seat.ok && cwd.ok && Array.isArray(argv)) || typeof isolationMode !== "string") {
    return err("invalid isolated launch");
  }
  const identity = readIdentity(resourceId, { isolationMode, profileName, argv });
  if (!identity) {
    return err("invalid isolated launch");
  }
  const { argv: logical } = identity;
  const args = logical.slice(1);
  return ok({
    seat: seat.value,
    cwd: cwd.value,
    token: "",
    isShell,
    isolation: identity,
    executable: cwd.value,
    args,
    launch: {
      isolation: identity,
      provider: logical[0] ?? "",
      workDir: cwd.value,
      env: {},
      extraArgs: args,
      model: undefined,
      requester: { kind: "host" },
      shouldRemainOnExit: remainOnExit,
    },
  });
}

export { readIsolatedTag, writeIsolatedTag };
