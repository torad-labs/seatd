// How every tool here runs: through the project's runner, `bun --bun x --no-install <tool>`. `--no-install` keeps bun
// from fetching a version bun.lock does not pin. The check and the tests that run the tools as it does take the
// command from here.

/** The command that runs the tool `name` with `rest`, through the bun on PATH. */
export const toolCommand = (name: string, ...rest: string[]): readonly string[] => [
  "bun",
  "--bun",
  "x",
  "--no-install",
  name,
  ...rest,
];

/** The flags the checks give `biome`, before the paths it lints or `.` for the whole tree. */
export const BIOME_FLAGS: readonly string[] = [
  "ci",
  "--colors=off",
  "--no-errors-on-unmatched",
  "--files-ignore-unknown=true",
];
