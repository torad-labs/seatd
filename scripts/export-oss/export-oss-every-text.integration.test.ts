import { expect, setDefaultTimeout, test } from "bun:test";
import { TEST_TIMEOUT_MS } from "../test-timeout.ts";
import { awsKey } from "./_export-oss-key.ts";
import { committedLink, exportOf, isWithoutGitleaks, redactedAs } from "./_export-oss-rig.ts";

/**
 * That gitleaks reads every text the export publishes, whatever the file is called and whatever its first bytes are.
 * Its default config passes over files by name (images, documents, lock files, vendored and installed code, a path
 * holding `gitleaks.toml`), and it skips a file whose start carries the mark of a binary format. Each test runs one
 * whole export over a tree holding a made-up key in each such file, and every one must be reported under its path.
 */

/** The export runs once over a tree of many files, so it is given the time of several tests. */
const EXPORT_TESTS = 2;
setDefaultTimeout(TEST_TIMEOUT_MS * EXPORT_TESTS);

/** What stands before a key on its line. */
const LEAD = "AWS_ACCESS_KEY_ID=";

/** Paths gitleaks' default allowlist passes over by name, one of each kind it names, that the export would publish. */
const PASSED_OVER_BY_NAME: readonly string[] = [
  "docs/diagram.svg",
  "assets/logo.png",
  "docs/manual.pdf",
  "docs/report.docx",
  "fonts/body.woff2",
  "bin/tool.exe",
  "bin/helper.dll",
  "data/blob.bin",
  "models/scene.gltf",
  "package-lock.json",
  "web/yarn.lock",
  "web/pnpm-lock.yaml",
  "deno.lock",
  "npm-shrinkwrap.json",
  "go.mod",
  "go.sum",
  "vendor/modules.txt",
  "vendor/github.com/acme/lib/lib.go",
  "vendor/bundle/gems/thing.rb",
  "gradlew",
  "mvnw",
  "gradle.lockfile",
  ".mvn/wrapper/MavenWrapperDownloader.java",
  "bower_components/lib/index.js",
  "web/jquery-3.7.1.min.js",
  "web/javascript.json",
  "Pipfile.lock",
  "poetry.lock",
  "venv/lib/python3.12/site-packages/thing.py",
  "thing-1.0.dist-info/METADATA",
  "gems/thing.gem",
  "build/verification-metadata.xml",
  "db/Database.refactorlog",
  "config/gitleaks.toml",
  "docs/gitleaks.toml.md",
  // Not in the allowlist, but read as archives by their names alone, which gitleaks then leaves unopened.
  "notes/data.zip",
  "notes/data.gz",
];

/** Where tar's and DICOM's marks lie in a file. */
const TAR_MARK_AT = 257;
const DICOM_MARK_AT = 128;

/** `mark` at byte `at` of a short text, so the text begins as a binary format does, and then a line with `key`. */
function markedText(mark: string, { at, key }: { at: number; key: string }): string {
  return `${"x".repeat(at)}${mark}\n${LEAD}${key}\n`;
}

/** The hits the report lists that gitleaks found. */
function credentialHitsOf(hits: readonly string[]): string[] {
  return hits.filter((hit) => hit.startsWith("gitleaks:")).sort();
}

/** What the export must report for `paths`: each one, or nothing with the stand-in gitleaks, which finds nothing. */
function expectedFor(paths: readonly string[]): string[] {
  const found = paths.map((path) => `gitleaks:aws-access-token\t${redactedAs("credential", path)}`).sort();
  return [found, []][Number(isWithoutGitleaks)] ?? found;
}

test("reports a credential in each kind of file gitleaks passes over by its name", async () => {
  const keys = PASSED_OVER_BY_NAME.map(() => awsKey());
  const tracked = new Map(
    PASSED_OVER_BY_NAME.map((path, at): [string, string] => [path, `${LEAD}${keys[at]}\n`]),
  );
  const result = await exportOf(tracked);
  expect(credentialHitsOf(result.hits)).toEqual(expectedFor(PASSED_OVER_BY_NAME));
  for (const key of keys) {
    expect(result.printed).not.toContain(key.slice("AKIA".length));
  }
});

test("reports a credential in a small file that begins as a binary format does, and in a link's target", async () => {
  const marked = new Map([
    ["notes/program.txt", markedText("MZ", { at: 0, key: awsKey() })],
    ["notes/paper.txt", markedText("%PDF-1.7", { at: 0, key: awsKey() })],
    ["notes/flash.txt", markedText("CWS", { at: 0, key: awsKey() })],
    ["notes/archive.txt", markedText("ustar", { at: TAR_MARK_AT, key: awsKey() })],
    ["notes/scan.txt", markedText("DICM", { at: DICOM_MARK_AT, key: awsKey() })],
  ]);
  const linkKey = awsKey();
  const result = await exportOf(marked, {
    async prepare(tree: string): Promise<void> {
      await committedLink(tree, { path: "docs/pointer", target: `../${LEAD}${linkKey}` });
    },
  });
  expect(credentialHitsOf(result.hits)).toEqual(expectedFor([...marked.keys(), "docs/pointer"]));
  expect(result.printed).not.toContain(linkKey.slice("AKIA".length));
});

/** A Kubernetes secret holding `value`, which gitleaks' rule for secrets reads only in a file named `.yaml` or `.yml`. */
function secretYaml(value: string): string {
  return `apiVersion: v1\nkind: Secret\nmetadata:\n  name: db\ndata:\n  password: ${value}\n`;
}

/** A value of base64 letters, made at random so that no file holds one. */
function secretValue(): string {
  return crypto.randomUUID().replaceAll("-", "");
}

test("reads a file under its own name for the rules of its kind, whatever folder holds it and however it begins", async () => {
  const vendored = secretValue();
  const marked = secretValue();
  // A folder the allowlist passes over, and a start that carries a binary format's mark.
  const paths = ["deploy/marked.yaml", "vendor/github.com/acme/deploy/secret.yaml"];
  const tracked = new Map([
    ["vendor/github.com/acme/deploy/secret.yaml", secretYaml(vendored)],
    ["deploy/marked.yaml", `MZ\n${secretYaml(marked)}`],
  ]);
  const result = await exportOf(tracked);
  const hits = result.hits.filter((hit) => hit.startsWith("gitleaks:kubernetes-secret-yaml"));
  const found = paths.map((path) => `gitleaks:kubernetes-secret-yaml\t${redactedAs("credential", path)}`);
  const expected = [found, []][Number(isWithoutGitleaks)] ?? found;
  expect(new Set(hits)).toEqual(new Set(expected));
  expect(result.printed).not.toContain(vendored);
  expect(result.printed).not.toContain(marked);
});
