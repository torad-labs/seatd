import { existsSync, readdirSync, realpathSync, statSync, watch } from "node:fs";
import { journalSegmentsOf } from "@seatd/protocol/pipe-journal-segments";

// A directory notification covers creation and rotation. On Darwin a write to an
// existing inode need not change its directory. Subscribe to the live segment too.
export function watchEndpoint(directory: string, changed: (error?: unknown) => void): () => void {
  using resources = new DisposableStack();
  function subscribe(path: string): void {
    const watcher = watch(realpathSync(path), { persistent: false }, () => changed());
    resources.defer(() => watcher.close());
    watcher.on("error", changed);
  }
  if (!existsSync(directory)) {
    subscribe(directory.slice(0, directory.lastIndexOf("/")));
  }
  if (existsSync(directory)) {
    subscribe(directory);
    if (statSync(directory).isDirectory()) {
      const names = readdirSync(directory);
      const tail = journalSegmentsOf(names).at(-1);
      if (tail) {
        subscribe(`${directory}/${tail.name}`);
      }
      if (names.includes("workflows.sqlite-wal")) {
        subscribe(`${directory}/workflows.sqlite-wal`);
      }
    }
  }
  const open = resources.move();
  return (): void => open.dispose();
}
