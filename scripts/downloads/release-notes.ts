// Prepares docs/releases/<version>.md for a GitHub release page by turning relative repository links into
// full https://github.com/<owner>/<repo>/blob/<tag>/<path> URLs.
//   bun scripts/downloads/release-notes.ts <sourcePath> <repository> <tag> <outputPath>
import { rewriteReleaseNotesLinks } from "./release-notes-links.ts";

const ARGUMENT_OFFSET = 2;
const EXPECTED_ARGUMENTS = 4;
const EXIT_USAGE = 64;

async function main(args: readonly string[]): Promise<void> {
  const [sourcePath, repository, tag, outputPath] = args;
  if (
    args.length !== EXPECTED_ARGUMENTS ||
    sourcePath === undefined ||
    repository === undefined ||
    tag === undefined ||
    outputPath === undefined
  ) {
    console.error(
      "usage: bun scripts/downloads/release-notes.ts <sourcePath> <repository> <tag> <outputPath>",
    );
    process.exit(EXIT_USAGE);
  }
  const source = await Bun.file(sourcePath).text();
  const rewritten = rewriteReleaseNotesLinks(source, { sourcePath, repository, tag });
  await Bun.write(outputPath, rewritten);
}

await main(Bun.argv.slice(ARGUMENT_OFFSET));
