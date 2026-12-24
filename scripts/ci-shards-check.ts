// Holds .github/workflows/ci.yml to what ci-shards.ts says the test shards must be:
//
//   bun scripts/ci-shards-check.ts
//
// Run by `bun run check` and by CI's own static part.

import { ciShardFindings } from "./ci-shards.ts";

const WORKFLOW = new URL("../.github/workflows/ci.yml", import.meta.url);
const path = ".github/workflows/ci.yml";

const file = Bun.file(WORKFLOW);
if (await file.exists()) {
  const findings = ciShardFindings(await file.text());
  if (findings.length === 0) {
    console.log(`${path}: the test shards cover the suite, less what a pull request may leave out`);
  } else {
    console.error(`${path}:\n${findings.map((finding) => `- ${finding}`).join("\n")}`);
    process.exitCode = 1;
  }
} else {
  console.error(`${path} is not there: the shards it names cannot be held`);
  process.exitCode = 1;
}
