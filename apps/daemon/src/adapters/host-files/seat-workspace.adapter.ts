import { lstatSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import type { WorkspaceFiles } from "#features/seats/seat-isolation.port.ts";
import type { Workspace } from "#features/seats/seat-isolation.types.ts";
import { ISOLATION_RESOURCE_ID } from "#kernel/isolation.ts";

const OCTAL = 8;
const PRIVATE = 0o700;
const FOLDERS = ["workspace", "home", "tmp", "xdg", "xdg/config", "xdg/cache", "xdg/data", "xdg/state"];

function ensureDirectory(path: string, operation: "create" | "verify"): void {
  if (lstatSync(path, { throwIfNoEntry: false }) === undefined) {
    if (operation === "verify") {
      throw new Error("unsafe_parent");
    }
    mkdirSync(path, { mode: PRIVATE });
  }
  const facts = lstatSync(path);
  if (!(facts.isDirectory() && facts.mode.toString(OCTAL).endsWith("0700")) || realpathSync(path) !== path) {
    throw new Error("unsafe_parent");
  }
}

function identity(root: string): Workspace {
  const stat = lstatSync(root, { bigint: true });
  if (!stat.isDirectory() || realpathSync(root) !== root) {
    throw new Error("unsafe_workspace");
  }
  return { mode: "ephemeral", root, fsDev: stat.dev.toString(), fsIno: stat.ino.toString() };
}

export function workspaceFiles(rootDir: string): WorkspaceFiles {
  function pathOf(id: string): string {
    if (!ISOLATION_RESOURCE_ID.test(id)) {
      throw new Error("invalid_resource");
    }
    return `${realpathSync(rootDir)}/isolated/ephemeral/${id}`;
  }
  function parents(operation: "create" | "verify"): void {
    const parent = `${realpathSync(rootDir)}/isolated`;
    ensureDirectory(parent, operation);
    ensureDirectory(`${parent}/ephemeral`, operation);
  }
  return {
    plan: (id: string): Workspace => ({ mode: "ephemeral", root: pathOf(id) }),
    create(id: string, record: (workspace: Workspace) => void): void {
      const root = pathOf(id);
      parents("create");
      mkdirSync(root, { mode: PRIVATE });
      record(identity(root));
      for (const folder of FOLDERS) {
        mkdirSync(`${root}/${folder}`, { mode: PRIVATE });
      }
    },
    remove(id: string, workspace: Workspace): void {
      const root = pathOf(id);
      if (workspace.root !== root) {
        throw new Error("ownership_mismatch");
      }
      parents("verify");
      if (lstatSync(root, { throwIfNoEntry: false }) === undefined) {
        return;
      }
      const actual = identity(root);
      if (actual.fsDev !== workspace.fsDev || actual.fsIno !== workspace.fsIno) {
        throw new Error("ownership_mismatch");
      }
      rmSync(root, { recursive: true });
      if (lstatSync(root, { throwIfNoEntry: false }) !== undefined) {
        throw new Error("workspace_remains");
      }
    },
  };
}
