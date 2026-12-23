import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { TEST_TIMEOUT_MS } from "../test-timeout.ts";
import {
  astGrepFindings,
  dependencyViolations,
  expectedLinesOf,
  filesReportedBy,
  type SourceLine,
  sourceOf,
} from "./_check-rules-tree.ts";

/*
 * A file is written whole in one place, @seatd/host's private-file module. ast-grep holds it at the import, where call
 * shapes cannot leak: one-atomic-replace refuses every name of node:fs or node:fs/promises that writes or opens
 * asynchronously, either module as a namespace, a default or a re-export, and Bun's writes to a path;
 * one-atomic-replace-open lets only the named files that read, create exclusively or append import openSync;
 * one-atomic-replace-flags refuses a truncating flag in any of them; one-atomic-replace-promises lets only two reading
 * files import promises, and one-atomic-replace-promises-reads holds them to its reads. dependency-cruiser lets
 * node:fs into that one module and lets only an app's host-files adapters reach it. Inside the module,
 * private-file-opens-only-temporaries lets it open a file to write only at a temporary name derived in the call.
 */

setDefaultTimeout(TEST_TIMEOUT_MS);

const RULES: readonly string[] = [
  "one-atomic-replace",
  "one-atomic-replace-open",
  "one-atomic-replace-flags",
  "one-atomic-replace-promises",
  "one-atomic-replace-promises-reads",
];
const OPENS_ONLY_TEMPORARIES = "private-file-opens-only-temporaries";
const FS_NAMES = "private-file-fs-names";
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
  "promises-import": 'import { promises } from "node:fs";\nawait promises.writeFile(p, "x");\n',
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

  test("the upgrade swap may rename and write its journal by hand, and still may not import openSync", async () => {
    const swap = "apps/cli/src/adapters/host-files/build-swap.adapter.ts";
    const findings = await astGrepFindings({
      [swap]: 'import { openSync, renameSync, writeFileSync } from "node:fs";\n',
    });

    expect(
      findings.filter((finding) => RULES.includes(finding.ruleId)).map((f) => [f.ruleId, f.line]),
    ).toEqual([["one-atomic-replace-open", 1]]);
  });
});

describe("one-atomic-replace, in the files that may open", () => {
  test("the workflow observer can only inspect a no-follow, non-blocking descriptor", async () => {
    const source = [
      'import { closeSync, constants, openSync } from "node:fs";',
      "openSync(path, constants.O_RDONLY + constants.O_NOFOLLOW + constants.O_NONBLOCK);",
      "openSync(path, constants.O_WRONLY);",
      "openSync(path, constants.O_RDONLY);",
      "const unsafe = openSync;",
    ].join("\n");
    const findings = await astGrepFindings({
      "apps/workflows/src/adapters/host-files/observation.adapter.ts": source,
    });
    const writeAccess = 3;
    const followsLinks = 4;
    const alias = 5;
    expect(findings.filter((f) => f.ruleId === "workflow-observation-read-only").map((f) => f.line)).toEqual([
      writeAccess,
      followsLinks,
      alias,
    ]);
  });

  test("a file that may open is still refused the asynchronous open and promises, whose handles write", async () => {
    const files = {
      [`${ADAPTERS}/peer-files.adapter.ts`]: [
        'import { openSync } from "node:fs";',
        'import { open } from "node:fs/promises";',
        'const flag = "w";',
        'await (await open(p, flag)).writeFile("x");',
        "",
      ].join("\n"),
      [`${ADAPTERS}/mcp-launch-files.adapter.ts`]: [
        'import { open } from "node:fs/promises";',
        'const flag = "w";',
        'await (await open(p, flag)).write("x");',
        "",
      ].join("\n"),
      [`${ADAPTERS}/pipe-start-records.adapter.ts`]: [
        'import { promises } from "node:fs";',
        'const flag = "w";',
        'await (await promises.open(p, flag)).write("x");',
        "",
      ].join("\n"),
    };
    const findings = await astGrepFindings(files);

    expect(new Set(filesReportedBy(findings, RULES))).toEqual(new Set(Object.keys(files)));
  });
});

describe("one-atomic-replace, in the two files that read through promises", () => {
  test("they may use only its reads", async () => {
    const realPath = `${ADAPTERS}/real-path.adapter.ts`;
    const controlPath = "apps/web/src/adapters/host-files/control-path.adapter.ts";
    const reads = ['import { promises } from "node:fs";', "await promises.realpath(p);"];
    const refused = [
      'await promises.writeFile(p, "x");',
      "await promises.rename(p, q);",
      'await promises.appendFile(p, "x");',
      "await promises.copyFile(p, q);",
      "await promises.cp(p, q);",
      "await promises.truncate(p);",
      "await promises.open(p, flag);",
      'await promises["writeFile"](p, "x");',
      "const { writeFile } = promises;",
      "const fsp = promises;",
    ];
    const findings = await astGrepFindings({
      [realPath]: [...reads, ...refused, ""].join("\n"),
      [controlPath]:
        'import { promises } from "node:fs";\nawait promises.lstat(p);\nawait promises.chmod(p, mode);\n',
    });

    expect(
      findings.filter((finding) => RULES.includes(finding.ruleId)).map((f) => [f.file, f.ruleId, f.line]),
    ).toEqual(
      refused.map((_, index) => [realPath, "one-atomic-replace-promises-reads", reads.length + index + 1]),
    );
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

describe("private-file-opens-only-temporaries", () => {
  const lines: readonly SourceLine[] = [
    { code: 'import { constants, openSync } from "node:fs";' },
    { code: "openSync(temporaryOf(path, write), CREATE_NEW, write.mode);" },
    { code: "openSync(folder, OPEN_FOLDER);" },
    // The module as it made a new file: the target's own name, created and then filled.
    { code: "descriptor = openSync(path, CREATE_NEW, mode);", reports: 1 },
    { code: "openSync(temporary, CREATE_NEW, mode);", reports: 1 },
    { code: "openSync(temporaryOf(path, write), constants.O_WRONLY + constants.O_CREAT, mode);", reports: 1 },
    { code: 'openSync(path, "w");', reports: 1 },
    { code: "const openFile = openSync;", reports: 1 },
    { code: "[[path, CREATE_NEW]].map(([name, flags]) => openSync(name, flags));", reports: 1 },
  ];

  test("the module opens to write only a temporary named in the call, and opens its folder to sync it", async () => {
    const findings = await astGrepFindings({ [MODULE]: sourceOf(lines) });

    expect(
      findings.filter((finding) => finding.ruleId === OPENS_ONLY_TEMPORARIES).map((finding) => finding.line),
    ).toEqual(expectedLinesOf(lines));
  });

  test("it holds the module alone: an adapter's exclusive create is one-atomic-replace-open's to judge", async () => {
    const findings = await astGrepFindings({ [`${ADAPTERS}/peer-files.adapter.ts`]: sourceOf(lines) });

    expect(findings.filter((finding) => finding.ruleId === OPENS_ONLY_TEMPORARIES)).toEqual([]);
  });
});

describe("private-file-fs-names", () => {
  const used =
    "closeSync, constants, fchmodSync, fsyncSync, linkSync, openSync, renameSync, unlinkSync, writeSync";
  const lines: readonly SourceLine[] = [
    { code: `import { ${used} } from "node:fs";` },
    { code: "renameSync(temporary, path);" },
    { code: 'import { openSync as openFile } from "node:fs";', reports: 1 },
    { code: 'import * as fs from "node:fs";', reports: 1 },
    { code: 'import fs from "node:fs";', reports: 1 },
    { code: 'import { writeFileSync } from "node:fs";', reports: 1 },
    { code: 'import { copyFileSync } from "fs";', reports: 1 },
    { code: 'import { open } from "node:fs/promises";', reports: 1 },
    { code: 'import { linkSync } from "node:fs/promises";', reports: 1 },
    { code: 'export { writeFileSync } from "node:fs";', reports: 1 },
    { code: 'await Bun.write(path, "x");', reports: 1 },
    { code: 'Bun.file(path).writer().write("x");', reports: 1 },
  ];

  test("the module imports from node:fs only the names it uses, by their own names, and reaches no Bun API", async () => {
    const findings = await astGrepFindings({ [MODULE]: sourceOf(lines) });

    expect(findings.filter((finding) => finding.ruleId === FS_NAMES).map((finding) => finding.line)).toEqual(
      expectedLinesOf(lines),
    );
  });
});
