import type { JsonRecord } from "./acp.types.ts";
import { type PermissionScope, RULE_KINDS } from "./acp-permission-scope.policy.ts";

/*
 * What Desktop is told when it asks which permission rules a session applies (`list_permission_rules`), in the shape
 * Claude Code 2.1.358 answers it. An `agy` session applies the rules and folders of Desktop's last `permissions` write
 * (`acp-permission-scope.policy.ts`) and those alone: no settings file's rules, so none is listed, and none here can be
 * edited where it came from.
 */

const FLAG_SETTINGS = "flagSettings";
const NO_SCOPE: PermissionScope = { allow: [], deny: [], ask: [], folders: [] };

/**
 * The answer to `list_permission_rules` of a session in `cwd`, started with the folders `addDirs`; `written` is the
 * scope of Desktop's last write, none when it wrote none.
 */
function permissionListingOf(
  written: PermissionScope | undefined,
  session: { readonly cwd: string; readonly addDirs: readonly string[] },
): JsonRecord {
  const scope = written ?? NO_SCOPE;
  return {
    state: {
      rules: RULE_KINDS.flatMap((behavior) =>
        scope[behavior].map(({ text }) => ({
          behavior,
          source: FLAG_SETTINGS,
          rule: text,
          editability: "readonly",
        })),
      ),
      workspaceDirectories: [
        ...session.addDirs.map((path) => ({ path, source: "cliArg" })),
        ...scope.folders.map((path) => ({ path, source: FLAG_SETTINGS })),
      ],
      originalCwd: session.cwd,
      managedOnly: false,
      fileReach: {},
      blockedCalls: [],
    },
  };
}

export { permissionListingOf };
