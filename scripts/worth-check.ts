// Rejects new tests that catch nothing a person would meet (`test-worth.ts`) and new messages that refuse or hand the
// work back to the person (`dead-ends.ts`):
//
//   bun scripts/worth-check.ts             what is new since the baseline
//   bun scripts/worth-check.ts --list      every one there is
//   bun scripts/worth-check.ts --shrink    record that there are fewer; it never records more
//
// The older ones are counted by kind and file in `scripts/worth-baseline.tsv`, which only shrinks.

import { handBacks, isProductSource } from "./dead-ends.ts";
import { type Finding, isTestSource, worthlessTests } from "./test-worth.ts";

const given: string | undefined = Bun.argv
  .find((argument) => argument.startsWith("--root="))
  ?.slice("--root=".length);
const tree: string = given ?? Bun.fileURLToPath(new URL("..", import.meta.url));
const BASELINE = `${tree}/scripts/worth-baseline.tsv`;
const HEAD = "# Older findings of scripts/worth-check.ts: kind, file, how many. It only shrinks.";
const INSTEAD: Readonly<Record<string, string>> = {
  "asserts-nothing": "It checks no outcome. Assert what a person or a client would see.",
  echo: "It expects back only what it handed over. Send it through the product and compare the far end.",
  "counts-calls": "It counts calls on its own stand-in. Assert the result that call was for.",
  "no-entrance":
    "It never enters the product by a request, a socket, a process or a command. Start the product as its user does.",
  "hands-back":
    "It refuses or leaves the next step to the person. Do it, or keep the request and offer: do it anyway (name the --flag), another way, or cancel.",
};

async function textsOf(files: readonly string[]): Promise<Map<string, string>> {
  return new Map(
    await Promise.all(
      files.map(async (path): Promise<[string, string]> => [path, await Bun.file(`${tree}/${path}`).text()]),
    ),
  );
}

const byText = (one: string, other: string): number => Number(one > other) - Number(one < other);
const keyOf = (finding: Finding): string => `${finding.kind}\t${finding.file}`;

async function allowedCounts(): Promise<Map<string, number>> {
  const rows = (await Bun.file(BASELINE).text())
    .split("\n")
    .filter((row) => row !== "" && !row.startsWith("#"));
  return new Map(
    rows.map((row): [string, number] => {
      const cut = row.lastIndexOf("\t");
      return [row.slice(0, cut), Number(row.slice(cut + 1))];
    }),
  );
}

const paths: readonly string[] = [
  ...new Bun.Glob("{apps,packages}/*/src/**/*.ts").scanSync({ cwd: tree }),
  ...new Bun.Glob("scripts/**/*.ts").scanSync({ cwd: tree }),
];
const findings: readonly Finding[] = [
  ...worthlessTests(await textsOf(paths.filter(isTestSource))),
  ...handBacks(await textsOf(paths.filter(isProductSource))),
];

if (Bun.argv.includes("--list")) {
  console.log(findings.map(({ kind, file, line, said }) => `${kind}\t${file}:${line}\t${said}`).join("\n"));
} else {
  const counts = Map.groupBy(findings, keyOf);
  const allowed = await allowedCounts();
  const added = [...counts].filter(([key, found]) => found.length > (allowed.get(key) ?? 0));
  const fewer = [...allowed].filter(([key, most]) => (counts.get(key)?.length ?? 0) < most);
  for (const [key, found] of added) {
    const [kind = "", file] = key.split("\t");
    console.error(
      `${kind}: ${file} has ${found.length}, and ${allowed.get(key) ?? 0} allowed. ${INSTEAD[kind]}`,
    );
    console.error(found.map(({ line, said }) => `    ${file}:${line} ${said}`).join("\n"));
  }
  const isShrinking = Bun.argv.includes("--shrink");
  if (!isShrinking && fewer.length > 0) {
    console.error(
      `${fewer.map(([key]) => key).join("\n")}\nhave fewer than recorded: run \`bun scripts/worth-check.ts --shrink\``,
    );
  }
  if (added.length > 0 || (!isShrinking && fewer.length > 0)) {
    process.exitCode = 1;
  } else {
    if (isShrinking) {
      const rows = [...counts].map(([key, found]) => `${key}\t${found.length}`).sort(byText);
      await Bun.write(BASELINE, `${HEAD}\n${rows.join("\n")}\n`);
    }
    console.log(`no new test that catches nothing, no new dead end; ${findings.length} older ones left`);
  }
}
