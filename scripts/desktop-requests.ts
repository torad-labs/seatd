// Prints, as JSON, the control requests a Claude Desktop install can send and the feature names it can read from a
// program it launches, read out of its bundle files (packages/pipe-plan/src/desktop-requests.policy.ts):
//   bun scripts/desktop-requests.ts <main bundle> [<renderer bundle>...]
// The main bundle is resources/app.asar under the install, /usr/lib/claude-desktop on Linux's deb, and the renderer's
// is resources/ion-dist.asar beside it. The output's "requests" and "features" are what
// fixtures/desktop-cli-protocol/desktop-requests.json records for a version; a "named_by_variable" count different from the fixture's means a request body Desktop
// names by a variable was added or removed, whose names are read by hand.
import { scanDesktopBundles } from "../packages/pipe-plan/src/desktop-requests.policy.ts";

const USAGE = "usage: bun scripts/desktop-requests.ts <main bundle> [<renderer bundle>...]";
const JSON_INDENT = 2;
const EXIT_USAGE = 2;

const [mainPath, ...otherPaths] = Bun.argv.slice(2);
if (mainPath === undefined) {
  console.error(USAGE);
  process.exit(EXIT_USAGE);
}
const [main, ...others]: string[] = await Promise.all(
  [mainPath, ...otherPaths].map((path) => Bun.file(path).text()),
);
const scan = scanDesktopBundles(main ?? "", others);
const printed = Object.fromEntries([
  ["requests", scan.requests],
  ["named_by_variable", scan.namedByVariable],
  ["features", scan.features],
]);
console.log(JSON.stringify(printed, null, JSON_INDENT));
