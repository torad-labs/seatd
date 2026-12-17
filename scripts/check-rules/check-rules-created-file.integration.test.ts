import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { TEST_TIMEOUT_MS } from "../test-timeout.ts";
import { astGrepFindings, expectedLinesOf, type SourceLine, sourceOf } from "./_check-rules-tree.ts";

/*
 * The two rules that keep a file seatd-pipe creates at the mode it asks for whatever the umask, and the one that keeps
 * a check run from ending the process. pipe-file-created-once lets only the creator name a creating flag;
 * pipe-file-created-owned holds every open that gives a mode, the creator's own among them, to an fchmod in the same
 * function; check-ends-without-exit refuses an exit in the check, where it would skip the `finally` that gives the
 * lock back.
 */

setDefaultTimeout(TEST_TIMEOUT_MS);

const CREATOR = "apps/pipe/src/adapters/host-files/append-file.adapter.ts";
const ADAPTER = "apps/pipe/src/adapters/host-files/widget-files.adapter.ts";

/** The lines `ruleId` reported in `file`. */
async function reportedLines(ruleId: string, file: string, source: string): Promise<number[]> {
  const findings = await astGrepFindings({ [file]: source });
  return findings.filter((finding) => finding.ruleId === ruleId).map((finding) => finding.line);
}

describe("pipe-file-created-once", () => {
  test("only the creator names a creating flag", async () => {
    const lines: SourceLine[] = [
      { code: 'import { constants, openSync } from "node:fs";' },
      { code: "const { O_WRONLY, O_CREAT } = constants;", reports: 1 },
      { code: "openSync(p, O_WRONLY + O_CREAT, 0o600);", reports: 1 },
      { code: "const flags = constants.O_APPEND + constants.O_CREAT;", reports: 1 },
      { code: 'openSync(p, "a", 0o600);', reports: 1 },
      { code: 'openSync(p, "wx");', reports: 1 },
      { code: 'openSync(p, "r");' },
      { code: "openSync(p, constants.O_RDONLY);" },
    ];

    expect(await reportedLines("pipe-file-created-once", ADAPTER, sourceOf(lines))).toEqual(
      expectedLinesOf(lines),
    );
    expect(await reportedLines("pipe-file-created-once", CREATOR, sourceOf(lines))).toEqual([]);
  });
});

describe("pipe-file-created-owned", () => {
  test("an open that gives a mode or creates by its string flag sets the mode with fchmod in the same function", async () => {
    const lines: SourceLine[] = [
      { code: 'import { fchmodSync, openSync } from "node:fs";' },
      { code: "function sealed(p: string): number {" },
      { code: "  const fd = openSync(p, flags, 0o600);" },
      { code: "  fchmodSync(fd, 0o600);" },
      { code: "  return fd;" },
      { code: "}" },
      { code: "function loose(p: string): number {" },
      { code: "  return openSync(p, flags, 0o600);", reports: 1 },
      { code: "}" },
      { code: 'const appended = (p: string): number => openSync(p, "a+");', reports: 1 },
      { code: "const read = (p: string): number => openSync(p, flags);" },
    ];

    expect(await reportedLines("pipe-file-created-owned", CREATOR, sourceOf(lines))).toEqual(
      expectedLinesOf(lines),
    );
  });
});

describe("check-ends-without-exit", () => {
  test("nothing in the check ends the process; its tests and scenes may", async () => {
    const lines: SourceLine[] = [
      { code: "process.exit(130);", reports: 1 },
      { code: "process.reallyExit(1);", reports: 1 },
      { code: "process.exitCode = 130;" },
      { code: 'process.kill(pid, "SIGTERM");' },
    ];
    const source = sourceOf(lines);

    expect(
      await reportedLines("check-ends-without-exit", "apps/pipe/src/check/check-end.adapter.ts", source),
    ).toEqual(expectedLinesOf(lines));
    expect(
      await reportedLines("check-ends-without-exit", "apps/pipe/src/check/_check-scene.ts", source),
    ).toEqual([]);
  });
});
