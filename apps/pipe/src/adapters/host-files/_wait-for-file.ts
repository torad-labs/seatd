import { existsSync } from "node:fs";

const INTERVAL = 20;

/** Looks again every while. A file watcher may take its first reading after a look, and miss what changed between. */
export async function until(
  path: string,
  ready: () => boolean,
  options?: { exited: Promise<number> },
): Promise<void> {
  let over: Error | undefined;
  void options?.exited.then(
    (code: number): void => {
      over = new Error(`launcher exited early: ${code}`);
    },
    (cause: unknown): void => {
      over = new Error("the launcher's end is not known", { cause });
    },
  );
  while (!(existsSync(path) && ready())) {
    if (over !== undefined) {
      throw over;
    }
    await Bun.sleep(INTERVAL);
  }
}
