// Holds .github/workflows/ci.yml to what ci-shards.ts says the test shards must be:
//
//   bun scripts/ci-shards-check.ts
//
// Run by `bun run check` and by CI's own static part.

import { ciShardFindings } from "./ci-shards.ts";

const path = ".github/workflows/ci.yml";
const findings = ciShardFindings(await Bun.file(new URL(`../${path}`, import.meta.url)).text());

if (findings.length === 0) {
  console.log(`${path}: the test shards cover the suite, less what a pull request may leave out`);
} else {
  console.error(`${path}:\n${findings.map((finding) => `- ${finding}`).join("\n")}`);
  process.exitCode = 1;
}
