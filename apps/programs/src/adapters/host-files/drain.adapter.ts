import { linkSync, mkdtempSync, rmSync } from "node:fs";

/** The final name only becomes visible after the last writer closed. Never clobber a prior copy. */
function publishDrain(destination: string, stage: (path: string) => void): void {
  const scratch = mkdtempSync(`${destination}.stage-`);
  try {
    const path = `${scratch}/workflows.sqlite`;
    stage(path);
    linkSync(path, destination);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export { publishDrain };
