import { mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import type { PipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2.types";

/* A journal's folder for one test, and what its frames say. */

const TEXT_CHARS = 200;
const TEXT = "x".repeat(TEXT_CHARS);
const CHILD = { child: 1 };
const CATALOG = {
  kind: "catalog",
  catalogRev: 3,
  adapter: "raw",
  facts: {},
  actions: {},
  interfaces: [],
} as const;

async function inFolder(run: (root: string) => void | Promise<void>): Promise<void> {
  const root = realpathSync(mkdtempSync("/tmp/pipe-journal-"));
  try {
    await run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function outputs(frames: readonly PipeStreamV2Frame[]): string[] {
  return frames.flatMap((frame) => {
    if (frame.kind === "output" && "text" in frame && frame.text !== undefined) {
      return [frame.text];
    }
    return [];
  });
}

function filesOf(directory: string): string[] {
  return readdirSync(directory).filter((name) => name.endsWith(".ndjson"));
}

export { CATALOG, CHILD, filesOf, inFolder, outputs, TEXT };
