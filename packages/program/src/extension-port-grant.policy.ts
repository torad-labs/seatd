import { fields } from "./control-fields.policy.ts";
import type { ExtensionPort } from "./program.types.ts";
import { named, reservedAction } from "./requirements.policy.ts";
import { positive } from "./schema.policy.ts";

const role = /^[a-z][a-z0-9-]{0,31}$/u;
const TRAILING_SLASHES = /\/+$/u;

function isDeniedPathCovered(requiredPath: string, candidatePaths: readonly string[]): boolean {
  return candidatePaths.some(
    (entry) => entry === requiredPath || requiredPath.startsWith(`${entry.replace(TRAILING_SLASHES, "")}/`),
  );
}

function normalizePortDeniedPaths(
  id: string,
  deniedPaths: readonly string[] | undefined,
  inheritedDeniedPaths: readonly string[] | undefined,
): readonly string[] | undefined {
  if (deniedPaths !== undefined) {
    const isValidArray =
      Array.isArray(deniedPaths) &&
      deniedPaths.every(
        (entry) => typeof entry === "string" && entry.startsWith("/") && !entry.includes("\0"),
      );
    if (!isValidArray) {
      throw new Error(`${id}: deniedPaths must be non-empty absolute paths`);
    }
  }
  const normalized = [...new Set(deniedPaths ?? [])].toSorted();
  for (const requiredPath of inheritedDeniedPaths ?? []) {
    if (!isDeniedPathCovered(requiredPath, normalized)) {
      throw new Error(`${id}: child port cannot drop inherited deniedPath ${requiredPath}`);
    }
  }
  if (normalized.length === 0) {
    return undefined;
  }
  return normalized;
}

interface PortGrantOptions {
  readonly inherited?: readonly string[] | undefined;
  readonly inheritedDeniedPaths?: readonly string[] | undefined;
}

function grant(port: ExtensionPort, options?: PortGrantOptions): ExtensionPort {
  fields(port, [
    "id",
    "child",
    "actions",
    "reserveMs",
    "successor",
    "realmPolicy",
    "isOpenTopology",
    "deniedPaths",
  ]);
  const { id, successor, actions, reserveMs, isOpenTopology } = port;
  const inherited = options?.inherited;
  const deniedPaths = normalizePortDeniedPaths(id, port.deniedPaths, options?.inheritedDeniedPaths);
  if (isOpenTopology !== undefined && isOpenTopology !== true) {
    throw new Error(`${id}: expected isOpenTopology to be true when set`);
  }
  if (!(named(id) && positive(reserveMs))) {
    throw new Error("Expected a named attachment port and positive reserve");
  }
  if (
    successor !== undefined &&
    !(
      typeof successor === "string" &&
      role.test(successor) &&
      !["host", "seat", "attach"].includes(successor)
    )
  ) {
    throw new Error(`${id}: expected a daemon role as successor`);
  }
  if (
    !(Array.isArray(actions) && actions.every(named)) ||
    new Set(actions).size !== actions.length ||
    actions.some(
      (action) => reservedAction(action) || (inherited !== undefined && !inherited.includes(action)),
    )
  ) {
    throw new Error(`${id}: invalid or widened action grant`);
  }
  return {
    id,
    child: port.child,
    ...(isOpenTopology === true && { isOpenTopology: true }),
    ...(port.realmPolicy !== undefined && { realmPolicy: port.realmPolicy }),
    ...(deniedPaths !== undefined && { deniedPaths }),
    actions: actions.toSorted(),
    reserveMs,
    ...(successor !== undefined && { successor }),
  };
}

export type { PortGrantOptions };
export { grant };
