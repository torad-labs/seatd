// How every tool here runs: through the project's runner, `bun --bun x --no-install <tool>`, the one path the laws of
// the nation give every run of a tool (Oct 19, 2026). `--no-install` keeps bun from fetching a version bun.lock does
// not pin. The check and the tests that run the tools as it does take the command from here.

import { RUNNING_BUN } from "./bun-pin.ts";

/** The command that runs the tool `name` with `rest`, through the Bun running this script. */
export const toolCommand = (name: string, ...rest: string[]): readonly string[] => [
  RUNNING_BUN,
  "--bun",
  "x",
  "--no-install",
  name,
  ...rest,
];
