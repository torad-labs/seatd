import type { PipeLauncher } from "./piped-launch.ts";

/** The pipe of this source tree, for the tests of a sandbox started through it. */
const PIPE: PipeLauncher = {
  command: [process.execPath, "--no-install", `${import.meta.dir}/../../../apps/pipe/src/main.ts`],
  env: Object.fromEntries([["PATH", "/usr/bin:/bin"]]),
};

/** That pipe, with its journals in a test's own folder. */
function pipeIn(folder: string): PipeLauncher {
  return { ...PIPE, journals: `${folder}/pipes` };
}

export { pipeIn };
