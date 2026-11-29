// How the check runs Biome, and what Biome's report says about the files it read. It loads no TypeScript, so the
// check may import it before its install.

/** The line Biome's report ends with, which counts the files it read, as "Checked 1 file in 2ms." */
const CHECKED_COUNT = /^Checked (?<count>\d+) files? in /mu;
/** Why the paths a change reaches were linted whole when Biome's report has no count. */
const NO_COUNT: string = "Biome printed no count of the files it read among the paths a change reaches";
/** Why they were linted whole when Biome read none of them. */
const NONE_READ: string = "Biome lints none of the paths a change reaches";

/** The flags the check gives `biome`, before the paths it lints or `.` for the whole tree. */
export const BIOME_FLAGS: readonly string[] = [
  "ci",
  "--colors=off",
  "--no-errors-on-unmatched",
  "--files-ignore-unknown=true",
];

/**
 * Why Biome, given the paths a change reaches and exiting 0, linted none of them, or undefined when it read one at
 * least. Biome reads no path it does not lint, as Markdown or a file biome.jsonc leaves out, and still exits 0, so a
 * change to such files alone would pass having linted nothing. A report with no count leaves what it read unknown,
 * as when Biome's wording changes, which is as much a reason.
 */
export function noneLinted(report: string): string | undefined {
  const count = CHECKED_COUNT.exec(report)?.groups?.count;
  if (count === undefined) {
    return NO_COUNT;
  }
  if (Number(count) === 0) {
    return NONE_READ;
  }
  return undefined;
}
