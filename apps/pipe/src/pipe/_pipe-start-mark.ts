import type { StartMark, StartMarkReading } from "./pipe-run.types.ts";

/** The marking command of a fake start mark, which stands for the real one's words. */
const MARK_ARGV: readonly string[] = ["/usr/libexec/start-mark", "--in-place"];

/** A start mark that reads as the test says; `isCleared` tells whether the launcher let go of it. */
function fakeStartMark(reading: StartMarkReading): { startMark(): StartMark; isCleared(): boolean } {
  let isCleared = false;
  return {
    startMark: () => ({
      argv: MARK_ARGV,
      read: () => reading,
      clear: (): void => {
        isCleared = true;
      },
    }),
    isCleared: () => isCleared,
  };
}

export { fakeStartMark, MARK_ARGV };
