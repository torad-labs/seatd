import { watch } from "node:fs";

export function watchEndpoint(directory: string, changed: (error?: unknown) => void): () => void {
  const watcher = watch(directory, { persistent: false }, () => changed());
  watcher.on("error", changed);
  return (): void => watcher.close();
}
