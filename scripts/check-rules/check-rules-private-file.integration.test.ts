import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { TEST_TIMEOUT_MS } from "../test-timeout.ts";
import { astGrepFindings, dependencyViolations, filesReportedBy } from "./_check-rules-tree.ts";

/*
 * A file is written whole in one place, @seatd/host's private-file module. ast-grep holds it at the import, where call
 * shapes cannot leak: one-atomic-replace refuses every name of node:fs or node:fs/promises that writes, and either
 * module as a namespace or a default, and Bun's writes to a path; one-atomic-replace-open lets only the named files
 * that read, create exclusively or append import an open; one-atomic-replace-flags refuses a truncating flag in any of
 * them. dependency-cruiser lets node:fs into that one module and lets only an app's host-files adapters reach it.
 */

setDefaultTimeout(TEST_TIMEOUT_MS);

const RULES: readonly string[] = [
  "one-atomic-replace",
  "one-atomic-replace-open",
  "one-atomic-replace-flags",
];
const MODULE = "packages/host/src/files/private-file.ts";
const ADAPTERS = "apps/pipe/src/adapters/host-files";

/** Every ordinary way to write a file whole by hand, each one a probe file of its own. */
const PROBES: Readonly<Record<string, string>> = {
  "write-file-sync": 'import { writeFileSync } from "node:fs";\nwriteFileSync(p, "x");\n',
  "rename-sync": 'import { renameSync } from "node:fs";\nrenameSync(p, q);\n',
  "fs-promises-write-file": 'import * as fs from "node:fs";\nawait fs.promises.writeFile(p, "x");\n',
  "renamed-namespace": 'import * as nodeFs from "node:fs";\nnodeFs.writeFileSync(p, "x");\n',
  "promises-namespace": 'import * as fsp from "node:fs/promises";\nawait fsp.writeFile(p, "x");\n',
  "default-import": 'import fs from "node:fs";\nfs.writeFileSync(p, "x");\n',
  "promises-rename": 'import { rename } from "node:fs/promises";\nawait rename(p, q);\n',
  "write-stream": 'import { createWriteStream } from "node:fs";\ncreateWriteStream(p).end("x");\n',
  "bound-bun-file-write": 'const f = Bun.file(p);\nawait f.write("x");\n',
  "bound-bun-file-writer": 'const f = Bun.file(p);\nf.writer().write("x");\n',
  "open-then-write":
    'import { openSync, writeSync } from "node:fs";\nwriteSync(openSync(p, O_WRONLY | O_CREAT), "x");\n',
  "file-handle": 'import { open } from "node:fs/promises";\nawait (await open(p, "w")).writeFile("x");\n',
  "append-file-sync": 'import { appendFileSync } from "node:fs";\nappendFileSync(p, "x");\n',
  "cp-sync": 'import { cpSync } from "node:fs";\ncpSync(p, q);\n',
  "bun-write": 'await Bun.write(p, "x");\n',
  "re-export": 'export { writeFileSync } from "node:fs";\n',
};

/** What is no whole-file write: importing what reads, process streams, a Bun file read, another program's rename. */
const READS = [
  'import { lstatSync, readFileSync, realpathSync } from "node:fs";',
  'await Bun.write(Bun.stderr, "x");',
  "await Bun.file(p).text();",
  "const sink = Bun.stderr; sink.writer();",
  "seats.rename(p, q);",
  "",
].join("\n");

describe("one-atomic-replace", () => {
  test("refuses every ordinary way to write a file whole by hand, in an adapter, a feature or a package", async () => {
    const probes = Object.entries(PROBES).map(([name, source]) => [`${ADAPTERS}/${name}.adapter.ts`, source]);
    const writes: Record<string, string> = {
      ...Object.fromEntries(probes),
      "apps/feature-daemon/src/features/widgets/widget.service.ts":
        'import { writeFileSync } from "node:fs";\n',
      "packages/host/src/linux/state.ts": 'import * as fsp from "node:fs/promises";\n',
    };
    const findings = await astGrepFindings({ ...writes, [`${ADAPTERS}/reads.adapter.ts`]: READS });

    expect(new Set(filesReportedBy(findings, RULES))).toEqual(new Set(Object.keys(writes)));
  });

  test("an open that truncates is refused even in a file that may open, and nothing is refused in the module", async () => {
    const opens = "apps/pipe/src/adapters/host-files/peer-files.adapter.ts";
    const lines = [
      'import { openSync } from "node:fs";',
      'openSync(p, "r");',
      'openSync(p, "w");',
      "openSync(p, O_TRUNC);",
    ];
    const source = [...lines, ""].join("\n");
    const truncating = [lines.indexOf('openSync(p, "w");') + 1, lines.indexOf("openSync(p, O_TRUNC);") + 1];
    const everything = Object.values(PROBES).join("");
    const findings = await astGrepFindings({
      [opens]: source,
      [MODULE]: everything,
      [`${ADAPTERS}/_state-fixture.ts`]: everything,
      [`${ADAPTERS}/state.adapter.integration.test.ts`]: everything,
    });

    expect(
      findings.filter((finding) => RULES.includes(finding.ruleId)).map((f) => [f.file, f.ruleId, f.line]),
    ).toEqual(truncating.map((line) => [opens, "one-atomic-replace-flags", line]));
  });

  test("the upgrade swap may rename and write its journal by hand, and still may not import an open", async () => {
    const swap = "apps/cli/src/adapters/host-files/build-swap.adapter.ts";
    const findings = await astGrepFindings({
      [swap]: 'import { openSync, renameSync, writeFileSync } from "node:fs";\n',
    });

    expect(
      findings.filter((finding) => RULES.includes(finding.ruleId)).map((f) => [f.ruleId, f.line]),
    ).toEqual([["one-atomic-replace-open", 1]]);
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
