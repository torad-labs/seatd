import type { JsonRecord } from "./acp.types.ts";

import { type PermissionScope, permissionScopeOf } from "./acp-permission-scope.policy.ts";

/*
 * What the tests of Desktop's permission rules (#135) share: a write read as the session reads it, a call `agy` names,
 * and what the rules say of it in a session at work in `CWD`. The file system is the edge: `realPlaceOf` is a table of
 * links, and a path it does not know cannot be proven.
 */

const HOME = "/home/zq";

function scopeOf(permissions: JsonRecord): PermissionScope {
  const scope = permissionScopeOf({ permissions }, HOME);
  if (scope === undefined) {
    throw new Error("the write was refused");
  }
  return scope;
}

export { HOME, scopeOf };
