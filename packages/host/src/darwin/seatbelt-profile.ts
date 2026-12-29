import { expandPathVariants } from "./confinement-paths.adapter.ts";

/*
 * The Seatbelt profile (SBPL) a confined program runs under on macOS: no network, no signal outside its own sandbox,
 * writing only in the folders it was given, and neither reading nor writing a denied path.
 */

const UNSAFE_SBPL = /["\\\r\n\0]/u;

function sbplQuote(path: string): string {
  if (UNSAFE_SBPL.test(path)) {
    throw new Error(`confinement_invalid_spec: unsafe character in sandbox path: ${path}`);
  }
  return `"${path}"`;
}

function buildSeatbeltProfile(input: {
  readonly writableDirs: readonly string[];
  readonly deniedPaths: readonly string[];
}): string {
  const writableFilters = expandPathVariants(input.writableDirs)
    .map((dir) => `(subpath ${sbplQuote(dir)})`)
    .join(" ");
  const deniedFilters = expandPathVariants(input.deniedPaths)
    .map((entry) => `(subpath ${sbplQuote(entry)})`)
    .join(" ");

  const lines = [
    "(version 1)",
    "(allow default)",
    "(deny signal)",
    "(allow signal (target self))",
    "(allow signal (target same-sandbox))",
    "(deny network-outbound (remote ip))",
    "(deny network-inbound)",
    "(deny network-bind)",
    "(deny network-outbound (remote unix-socket))",
    `(allow network-outbound (remote unix-socket ${writableFilters}))`,
    "(deny file-write*)",
    `(allow file-write* ${writableFilters} (literal "/dev/null") (literal "/dev/zero") (literal "/dev/dtracehelper"))`,
  ];
  if (deniedFilters.length > 0) {
    lines.push(`(deny file-read* ${deniedFilters})`);
    lines.push(`(deny file-write* ${deniedFilters})`);
  }
  return lines.join("\n");
}

export { buildSeatbeltProfile };
