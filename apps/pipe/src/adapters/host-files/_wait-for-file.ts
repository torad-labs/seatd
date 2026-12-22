import { existsSync, unwatchFile, watchFile } from "node:fs";

const INTERVAL = 20;

export async function until(
  path: string,
  ready: () => boolean,
  options?: { exited: Promise<number> },
): Promise<void> {
  const done = Promise.withResolvers<void>();
  const check = (): void => {
    try {
      if (existsSync(path) && ready()) {
        done.resolve();
      }
    } catch (error) {
      done.reject(error);
    }
  };
  watchFile(path, { interval: INTERVAL }, check);
  try {
    check();
    if (options !== undefined) {
      void options.exited.then(
        (code: number): void => done.reject(new Error(`launcher exited early: ${code}`)),
        done.reject,
      );
    }
    await done.promise;
  } finally {
    unwatchFile(path, check);
  }
}
