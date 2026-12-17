// The tests a `bun test` run left out, read from the JUnit report it writes with
// `--reporter=junit --reporter-outfile=<path>`. bun test exits 0 when a test is skipped or marked todo,
// so the check reads this report to tell a green run from one that left behavior unchecked. The tests that
// failed are read from it too, with their errors, which the check prints at its end: bun test prints a
// failure's error where the test ran, deep in its output, and a reader of the output's tail sees only names.

const ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const ENTITY = /&(?:#x[0-9a-f]+|#[0-9]+|[a-z]+);/giu;
const ATTRIBUTE = /(?<key>[\w:-]+)="(?<value>[^"]*)"/gu;
const TESTCASE = /<testcase\b(?<tag>[^>]*?)(?:\/>|>(?<body>[\s\S]*?)<\/testcase>)/gu;
const SKIPPED_MARKER = /<skipped\b(?<attributes>[^>]*)\/?>/u;
const FAILURE_MARKER = /<failure\b(?<attributes>[^>]*?)(?:\/>|>(?<body>[\s\S]*?)<\/failure>)/u;
/** A failure's error past this many lines is cut, so a few failures stay together at the output's end. */
const FAILURE_LINES = 40;

function decoded(text: string): string {
  return text.replace(ENTITY, (whole) => {
    const entity = whole.slice(1, -1);
    if (entity.startsWith("#x") || entity.startsWith("#X")) {
      return String.fromCodePoint(Number.parseInt(entity.slice(2), 16));
    }
    if (entity.startsWith("#")) {
      return String.fromCodePoint(Number.parseInt(entity.slice(1), 10));
    }
    return ENTITIES[entity] ?? whole;
  });
}

function attributesOf(tag: string): ReadonlyMap<string, string> {
  const attributes = new Map<string, string>();
  for (const match of tag.matchAll(ATTRIBUTE)) {
    const key = match.groups?.key;
    const value = match.groups?.value;
    if (key !== undefined && value !== undefined) {
      attributes.set(key, decoded(value));
    }
  }
  return attributes;
}

/** The describe blocks around a test and its own name, joined by " > ". */
function nameOf(attributes: ReadonlyMap<string, string>): string {
  const group = attributes.get("classname") ?? "";
  const own = attributes.get("name") ?? "";
  if (group === "") {
    return own;
  }
  return `${group} > ${own}`;
}

/** A failure's error: its body, which holds where it was thrown, or its message when it has no body. */
function errorOf(marker: { readonly attributes?: string; readonly body?: string }): string {
  const body = decoded(marker.body ?? "").trim();
  if (body !== "") {
    return body;
  }
  return attributesOf(marker.attributes ?? "").get("message") ?? "";
}

function reasonOf(markerAttributes: string): "skipped" | "todo" {
  if (attributesOf(markerAttributes).get("message") === "TODO") {
    return "todo";
  }
  return "skipped";
}

export interface SkippedTest {
  /** The test file, relative to where bun test ran. */
  readonly file: string;
  /** 1-based, where the test is declared. */
  readonly line: number;
  /** The describe blocks around the test and its own name, joined by " > ". */
  readonly name: string;
  readonly reason: "skipped" | "todo";
}

/** Every test case the report marks skipped, a todo included, in the order the report lists them. */
export function skippedTests(report: string): SkippedTest[] {
  const skipped: SkippedTest[] = [];
  for (const match of report.matchAll(TESTCASE)) {
    const body = match.groups?.body ?? "";
    const marker = SKIPPED_MARKER.exec(body);
    if (marker !== null) {
      const attributes = attributesOf(match.groups?.tag ?? "");
      skipped.push({
        file: attributes.get("file") ?? "",
        line: Number(attributes.get("line") ?? 0),
        name: nameOf(attributes),
        reason: reasonOf(marker.groups?.attributes ?? ""),
      });
    }
  }
  return skipped;
}

/** Every test case the report lists, whatever became of it, by the file it is declared in. */
export function reportedTests(report: string): { readonly file: string; readonly name: string }[] {
  const reported: { readonly file: string; readonly name: string }[] = [];
  for (const match of report.matchAll(TESTCASE)) {
    const attributes = attributesOf(match.groups?.tag ?? "");
    reported.push({ file: attributes.get("file") ?? "", name: nameOf(attributes) });
  }
  return reported;
}

export interface FailedTest {
  /** The test file, relative to where bun test ran. */
  readonly file: string;
  /** 1-based, where the test is declared. */
  readonly line: number;
  /** The describe blocks around the test and its own name, joined by " > ". */
  readonly name: string;
  /** What the test failed on, as bun test printed it: the error, and where it was thrown. */
  readonly error: string;
}

/** Every test case the report marks failed, with its error, in the order the report lists them. */
export function failedTests(report: string): FailedTest[] {
  const failed: FailedTest[] = [];
  for (const match of report.matchAll(TESTCASE)) {
    const marker = FAILURE_MARKER.exec(match.groups?.body ?? "");
    if (marker !== null) {
      const attributes = attributesOf(match.groups?.tag ?? "");
      failed.push({
        file: attributes.get("file") ?? "",
        line: Number(attributes.get("line") ?? 0),
        name: nameOf(attributes),
        error: errorOf(marker.groups ?? {}),
      });
    }
  }
  return failed;
}

/** Each failed test with its place and its error, as the check prints them; an error past its lines is cut. */
export function describeFailed(tests: readonly FailedTest[]): string {
  return tests
    .map((test) => {
      const lines = test.error.split("\n");
      const shown = lines.slice(0, FAILURE_LINES);
      if (lines.length > FAILURE_LINES) {
        shown.push(`… ${lines.length - FAILURE_LINES} more line(s)`);
      }
      return [`fail  ${test.file}:${test.line}  ${test.name}`, ...shown.map((line) => `      ${line}`)].join(
        "\n",
      );
    })
    .join("\n\n");
}

/** One line per test left out, as the check prints it. */
export function describeSkipped(tests: readonly SkippedTest[]): string {
  return tests.map((test) => `${test.reason}  ${test.file}:${test.line}  ${test.name}`).join("\n");
}
