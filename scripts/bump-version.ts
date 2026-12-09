// The release version, set in every place a release needs it with one command, or checked there.
//   bun scripts/bump-version.ts <version>   writes <version> everywhere; it must be newer than the current one
//   bun scripts/bump-version.ts --check     exits 1, naming each place, when any place disagrees with the source
// The places are scripts/version-places.ts's table. A version names one build: a published one is never re-cut, and a
// fix ships as a new version made here (CONTRIBUTING.md, "Versions and releases").
import { bumpVersion, disagreements, readVersions } from "./version-places.ts";

const ARGUMENT_OFFSET = 2;
const EXIT_OK = 0;
const EXIT_REFUSED = 1;
const EXIT_USAGE = 64;
const root = Bun.fileURLToPath(new URL("..", import.meta.url));
const words = Bun.argv.slice(ARGUMENT_OFFSET);

async function run(): Promise<typeof EXIT_OK | typeof EXIT_REFUSED | typeof EXIT_USAGE> {
  const [word] = words;
  if (words.length !== 1 || word === undefined) {
    console.error("usage: bun scripts/bump-version.ts <version> | --check");
    return EXIT_USAGE;
  }
  if (word === "--check") {
    const readings = await readVersions(root);
    const found = disagreements(readings);
    if (found.length > 0) {
      console.error(`the version's places disagree:\n${found.map((line) => `  ${line}`).join("\n")}`);
      console.error("set them all with: bun scripts/bump-version.ts <version>");
      return EXIT_REFUSED;
    }
    console.log(`every place names ${readings[0]?.version}`);
    return EXIT_OK;
  }
  const refused = await bumpVersion(root, word);
  if (refused.length > 0) {
    console.error(`nothing was written:\n${refused.map((line) => `  ${line}`).join("\n")}`);
    return EXIT_REFUSED;
  }
  console.log(`every place now names ${word}; commit them together, then tag v${word} on main`);
  return EXIT_OK;
}

process.exit(await run());
