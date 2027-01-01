import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { TEST_TIMEOUT_MS } from "../test-timeout.ts";
import { astGrepFindings, expectedLinesOf, type SourceLine, sourceOf } from "./_check-rules-tree.ts";

/*
 * The rules that keep a file seatd-pipe creates at the mode it asks for whatever the umask. pipe-file-created-once lets only the creator name a creating flag;
 * pipe-file-created-exclusively holds the creator to exclusive creates; pipe-file-created-owned holds every open that
 * gives a mode, the creator's own among them, to an fchmod of the descriptor it returned, in the same function.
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
  test("only the creator names a creating flag, in any of its forms", async () => {
    const lines: SourceLine[] = [
      { code: 'import { constants, openSync } from "node:fs";' },
      { code: "const { O_WRONLY, O_CREAT } = constants;", reports: 1 },
      { code: "openSync(p, O_WRONLY + O_CREAT, 0o600);", reports: 1 },
      { code: "const flags = constants.O_APPEND + constants.O_CREAT;", reports: 1 },
      { code: 'openSync(p, "a", 0o600);', reports: 1 },
      { code: 'openSync(p, "wx");', reports: 1 },
      { code: 'openSync(p, "as");', reports: 1 },
      { code: 'openSync(p, "xa");', reports: 1 },
      { code: 'openSync(p, "sa+");', reports: 1 },
      { code: 'openSync(p, "r");' },
      { code: 'openSync(p, "rs+");' },
      { code: "openSync(p, constants.O_RDONLY);" },
    ];

    expect(await reportedLines("pipe-file-created-once", ADAPTER, sourceOf(lines))).toEqual(
      expectedLinesOf(lines),
    );
    expect(await reportedLines("pipe-file-created-once", CREATOR, sourceOf(lines))).toEqual([]);
  });
});

describe("pipe-file-created-exclusively", () => {
  test("the creator creates only with O_EXCL, or a string flag with x", async () => {
    const lines: SourceLine[] = [
      { code: 'import { constants, openSync } from "node:fs";' },
      { code: "const { O_WRONLY, O_CREAT, O_EXCL } = constants;" },
      { code: "openSync(p, O_WRONLY + O_CREAT + O_EXCL, 0o600);" },
      { code: "openSync(p, constants.O_WRONLY + constants.O_CREAT);", reports: 1 },
      { code: "const creating = O_WRONLY + O_CREAT;", reports: 1 },
      { code: "openSync(p, O_EXCL, O_CREAT);", reports: 1 },
      { code: 'openSync(p, "a", 0o600);', reports: 1 },
      { code: 'openSync(p, "as");', reports: 1 },
      { code: 'openSync(p, "wx");' },
      { code: 'openSync(p, "xa+");' },
    ];

    expect(await reportedLines("pipe-file-created-exclusively", CREATOR, sourceOf(lines))).toEqual(
      expectedLinesOf(lines),
    );
  });
});

describe("pipe-file-created-owned", () => {
  test("an open that gives a mode or can create sets the mode of its own descriptor with fchmod", async () => {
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
      { code: "function another(p: string, other: number): number {" },
      { code: "  const fd = openSync(p, flags, 0o600);", reports: 1 },
      { code: "  fchmodSync(other, 0o600);" },
      { code: "  return fd;" },
      { code: "}" },
      { code: 'const appended = (p: string): number => openSync(p, "a+");', reports: 1 },
      { code: 'const xa = (p: string): number => openSync(p, "xa");', reports: 1 },
      { code: "const read = (p: string): number => openSync(p, flags);" },
    ];

    expect(await reportedLines("pipe-file-created-owned", CREATOR, sourceOf(lines))).toEqual(
      expectedLinesOf(lines),
    );
  });
});
