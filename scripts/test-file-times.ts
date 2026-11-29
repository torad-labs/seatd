// What each test file took, read from the JUnit report `bun test` writes for the check. The check prints the slowest,
// so every run's record says where its time went, and the next trim starts from it (31-container-check.md). A file's
// own suite is the one named for the file; the describes inside it are suites too, named for themselves.

const TESTSUITE = /<testsuite\b(?<tag>[^>]*)>/gu;
const NAME = /\bname="(?<value>[^"]*)"/u;
const FILE = /\bfile="(?<value>[^"]*)"/u;
const TIME = /\btime="(?<value>[0-9.]+)"/u;

export interface FileTime {
  readonly file: string;
  readonly seconds: number;
}

/** Each test file's own time, by its suite, the slowest first. */
export function fileTimes(report: string): FileTime[] {
  const times: FileTime[] = [];
  for (const match of report.matchAll(TESTSUITE)) {
    const tag = match.groups?.tag ?? "";
    const file = FILE.exec(tag)?.groups?.value;
    const time = TIME.exec(tag)?.groups?.value;
    if (file !== undefined && time !== undefined && NAME.exec(tag)?.groups?.value === file) {
      times.push({ file, seconds: Number(time) });
    }
  }
  return times.toSorted((a, b) => b.seconds - a.seconds);
}

/** The first `count` of them on one line, as `<seconds>s <file>` apart by commas. */
export function describeSlowest(times: readonly FileTime[], count: number): string {
  return times
    .slice(0, count)
    .map((time) => `${time.seconds.toFixed(1)}s ${time.file}`)
    .join(", ");
}
