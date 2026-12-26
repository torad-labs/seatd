import { existsSync, watch } from "node:fs";

export function watchEndpoint(directory: string, changed: (error?: unknown) => void): () => void {
  if (!existsSync(directory)) {
    const parent = watch(directory.slice(0, directory.lastIndexOf("/")), { persistent: false }, () => {
      if (existsSync(directory)) {
        changed();
      }
    });
    parent.on("error", changed);
    if (!existsSync(directory)) {
      return (): void => parent.close();
    }
    parent.close();
  }
  const watcher = watch(directory, { persistent: false }, () => changed());
  watcher.on("error", changed);
  return (): void => watcher.close();
}
