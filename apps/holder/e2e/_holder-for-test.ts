import { freshHome, type RunningHolder, startHolder } from "./_running-holder.ts";

/** What the holders of the running test leave to be undone; `releaseHolders` undoes it, the latest first. */
export const cleanups: (() => Promise<unknown>)[] = [];

/** For a test file's own `afterEach`: a hook registered here would run for the first file that imports this alone. */
export async function releaseHolders(): Promise<void> {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
}

/** A holder on a root of its own, both gone once the test's `releaseHolders` has run. */
export async function holderForTest(): Promise<RunningHolder> {
  const home = freshHome();
  const holder = await startHolder(home.root);
  cleanups.push(home.remove);
  cleanups.push(async (): Promise<number> => {
    holder.signal("SIGKILL");
    return await holder.exited;
  });
  return holder;
}
