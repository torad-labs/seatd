import { afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";

/**
 * Makes a test file's temporary folders, each named from `prefix`. A test file calls it once itself, so the cleanup is
 * that file's own. The tests of an integration file run at once (bunfig.toml, concurrentTestGlob), so the folders go
 * when all of them are done: removed after each, one test's would go while another still uses its file.
 */
export function temporaryFolders(prefix: string): () => string {
  const folders: string[] = [];
  afterAll(() => {
    for (const folder of folders) {
      rmSync(folder, { recursive: true, force: true });
    }
  });
  return (): string => {
    const folder = mkdtempSync(prefix);
    folders.push(folder);
    return folder;
  };
}
