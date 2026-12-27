import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { workspaceFiles } from "./seat-workspace.adapter.ts";

const LENGTH = 32;
const id = `res_${"a".repeat(LENGTH)}`;
test("cleanup refuses an unowned tree, changed inode, symlink referrer and symlink target", () => {
  const home = mkdtempSync("/tmp/seatd-workspace-");
  try {
    const files = workspaceFiles(home);
    const plan = files.plan(id);
    const { root } = plan;
    let owned = plan;
    files.create(id, (workspace) => {
      owned = workspace;
    });
    const sentinel = `${root}/workspace`;
    expect(existsSync(sentinel)).toBe(true);
    expect(() =>
      files.create(id, () => {
        throw new Error("already owned");
      }),
    ).toThrow();
    expect(() => files.remove(id, plan)).toThrow();
    expect(() => files.remove(id, { ...owned, fsDev: "wrong" })).toThrow();
    const away = `${home}/original`;
    renameSync(root, away);
    mkdirSync(root);
    expect(() => files.remove(id, owned)).toThrow();
    renameSync(root, `${home}/unowned`);
    symlinkSync(away, root);
    expect(() => files.remove(id, owned)).toThrow();
    renameSync(root, `${home}/link`);
    renameSync(away, root);
    const parent = `${home}/isolated`;
    renameSync(parent, away);
    expect(() => files.remove(id, owned)).toThrow("unsafe_parent");
    expect(existsSync(parent)).toBe(false);
    symlinkSync(away, parent);
    expect(() => files.remove(id, owned)).toThrow();
    expect(existsSync(sentinel)).toBe(true);
    renameSync(parent, `${home}/parent-link`);
    renameSync(away, parent);
    files.remove(id, owned);
    expect(existsSync(root)).toBe(false);
    files.remove(id, owned);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
