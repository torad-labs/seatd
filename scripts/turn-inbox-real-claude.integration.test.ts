import { describe, expect, test } from "bun:test";

/*
 * How scripts/turn-inbox-real-claude.sh judges a Bun run, on the summaries Bun writes: Bun leaves out the line for a
 * count of zero, so an all-pass run has no fail and no skip line, and that must read as six passed, none failed, none
 * skipped. A skip is never a pass.
 */

const SCRIPT = Bun.fileURLToPath(new URL("turn-inbox-real-claude.sh", import.meta.url));
const OK = 0;
const FAILED = 1;
const NOT_ALL_RAN = 2;

async function judged(summary: string, bunStatus: number): Promise<number> {
  const file = `/tmp/turn-inbox-judge-${crypto.randomUUID()}.log`;
  await Bun.write(file, summary);
  const child = Bun.spawn(["bash", SCRIPT], {
    env: Object.fromEntries([
      ["PATH", Bun.env.PATH ?? ""],
      ["TURN_INBOX_JUDGE", file],
      ["TURN_INBOX_JUDGE_STATUS", String(bunStatus)],
    ]),
    stdout: "ignore",
    stderr: "ignore",
  });
  const code = await child.exited;
  await Bun.file(file).delete();
  return code;
}

describe("the real-Claude run's verdict", () => {
  test("omitting zero counts and printing them both report a clean run", async () => {
    expect(await judged(" 6 pass\nRan 6 tests across 1 file. [31.00s]\n", 0)).toBe(OK);
    expect(await judged(" 6 pass\n 0 skip\n 0 fail\n 12 expect() calls\n", 0)).toBe(OK);
  });

  test("no counts or a skip beside the full pass count never proves all scenarios ran", async () => {
    expect(await judged("the run died before it reported\n", 0)).toBe(NOT_ALL_RAN);
    expect(await judged(" 6 pass\n 1 skip\n", 0)).toBe(NOT_ALL_RAN);
  });

  test("a failing scenario fails, and so does a bun that exited non-zero", async () => {
    expect(await judged(" 5 pass\n 1 fail\n", 0)).toBe(FAILED);
    expect(await judged(" 6 pass\n", 1)).toBe(FAILED);
  });
});
