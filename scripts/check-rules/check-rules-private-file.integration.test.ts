import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { TEST_TIMEOUT_MS } from "../test-timeout.ts";
import {
  astGrepFindings,
  dependencyViolations,
  expectedLinesOf,
  linesReportedBy,
  type SourceLine,
  sourceOf,
} from "./_check-rules-tree.ts";

/*
 * A file is written whole in one place, @seatd/host's private-file module: ast-grep's one-atomic-replace refuses a
 * truncating write or a rename by hand anywhere else, and dependency-cruiser lets node:fs into that one module and
 * lets only an app's host-files adapters reach it.
 */

setDefaultTimeout(TEST_TIMEOUT_MS);

const RULE = "one-atomic-replace";
const MODULE = "packages/host/src/files/private-file.ts";

const WRITE_CASES: readonly SourceLine[] = [
  { code: 'import { openSync, promises, renameSync, writeFileSync } from "node:fs";', reports: 2 },
  { code: "declare const path: string;" },
  { code: "writeFileSync(path, 'x');", reports: 1 },
  { code: "renameSync(path, path);", reports: 1 },
  { code: "const move = renameSync;", reports: 1 },
  { code: "await Bun.write(path, 'x');", reports: 1 },
  { code: "await Bun.file(path).write('x');", reports: 1 },
  { code: "await promises.rename(path, path);", reports: 1 },
  { code: "await promises.writeFile(path, 'x');", reports: 1 },
  { code: "openSync(path, 'w');", reports: 1 },
  { code: "openSync(path, 'w+', 0o600);", reports: 1 },
  { code: "openSync(path, 'r+');", reports: 1 },
  { code: "openSync(path, O_WRONLY + O_TRUNC);", reports: 1 },
  // What is not a whole-file write: an exclusive create, an append, a read, a process stream, another rename.
  { code: "openSync(path, 'wx', 0o600);" },
  { code: "openSync(path, O_WRONLY + O_CREAT + O_EXCL + O_NOFOLLOW, 0o600);" },
  { code: "openSync(path, 'a', 0o600);" },
  { code: "openSync(path, 'r');" },
  { code: "await Bun.write(Bun.stderr, 'x');" },
  { code: "seats.rename(path, path);" },
];

describe("one-atomic-replace", () => {
  test("refuses a whole-file write by hand in any app or package, and allows it in the one module and the upgrade swap", async () => {
    const sample = sourceOf(WRITE_CASES);
    const adapter = "apps/pipe/src/adapters/host-files/state.adapter.ts";
    const feature = "apps/feature-daemon/src/features/widgets/widget.service.ts";
    const packaged = "packages/host/src/linux/state.ts";
    const swap = "apps/cli/src/adapters/host-files/build-swap.adapter.ts";
    const helper = "apps/pipe/src/adapters/host-files/_state-fixture.ts";
    const testFile = "apps/pipe/src/adapters/host-files/state.adapter.integration.test.ts";
    const findings = await astGrepFindings({
      [adapter]: sample,
      [feature]: sample,
      [packaged]: sample,
      [MODULE]: sample,
      [swap]: sample,
      [helper]: sample,
      [testFile]: sample,
    });

    const expected = expectedLinesOf(WRITE_CASES);
    expect(linesReportedBy(findings, { ruleId: RULE, file: adapter })).toEqual(expected);
    expect(linesReportedBy(findings, { ruleId: RULE, file: feature })).toEqual(expected);
    expect(linesReportedBy(findings, { ruleId: RULE, file: packaged })).toEqual(expected);
    for (const allowed of [MODULE, swap, helper, testFile]) {
      expect(linesReportedBy(findings, { ruleId: RULE, file: allowed })).toEqual([]);
    }
  });
});

describe("the private-file module's boundaries", () => {
  const writes = 'import { renameSync } from "node:fs";\nexport const replace = renameSync;\n';

  test("node:fs is allowed in the one module and nowhere else beside @seatd/host's contracts, and no other Node module is", async () => {
    const joins = 'import { join } from "node:path";\nexport const joined = join;\n';
    const violations = await dependencyViolations(
      {
        [MODULE]: writes + joins,
        "packages/host/src/files/other-file.ts": writes,
      },
      "packages",
    );

    expect(
      violations.filter(
        ([, rule]) => rule === "node-only-in-host-files" || rule === "node-fs-only-in-fs-adapters",
      ),
    ).toEqual([
      ["packages/host/src/files/other-file.ts", "node-only-in-host-files"],
      [MODULE, "node-fs-only-in-fs-adapters"],
    ]);
  });

  test("only an app's host-files adapters reach the module", async () => {
    const importsModule = (from: string): string =>
      `import { replace } from "${"../".repeat(from.split("/").length - 1)}${MODULE}";\nexport const used = replace;\n`;
    const adapter = "apps/pipe/src/adapters/host-files/state.adapter.ts";
    const transcripts = "apps/feature-daemon/src/adapters/transcripts/state.adapter.ts";
    const feature = "apps/feature-daemon/src/features/widgets/widget.service.ts";
    const composition = "apps/terminal-holder/src/composition/holder-root.ts";
    const violations = await dependencyViolations(
      {
        [MODULE]: writes,
        [adapter]: importsModule(adapter),
        [transcripts]: importsModule(transcripts),
        [feature]: importsModule(feature),
        [composition]: importsModule(composition),
      },
      "apps",
    );

    expect(violations.filter(([, rule]) => rule === "private-file-for-host-files-only")).toEqual([
      [transcripts, "private-file-for-host-files-only"],
      [feature, "private-file-for-host-files-only"],
      [composition, "private-file-for-host-files-only"],
    ]);
  });
});
