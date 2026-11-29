import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { TEST_TIMEOUT_MS } from "../test-timeout.ts";
import {
  astGrepFindings,
  biomeReports,
  dependencyViolations,
  FEATURE,
  filesReportedBy,
} from "./_check-rules-tree.ts";

/**
 * The rules `bun run check` holds on where a file may reach, and on the globals it may use, run the way it
 * runs them over a tree this test writes under /tmp: the import or the global the layers refuse is reported,
 * and the shape they allow is not.
 */

setDefaultTimeout(TEST_TIMEOUT_MS);

const SRC = "apps/feature-daemon/src";
const PROBE = `${SRC}/extensions/probe`;

const typeImport = (name: string, from: string): string => `import type { ${name} } from "${from}";\n`;
const valueImport = (name: string, from: string): string => `import { ${name} } from "${from}";\n`;
const uses = (name: string): string => `export type Uses = ${name};\n`;

/**
 * The files of one tree. `probe` is a test extension: no extension ships, so this tree is what keeps the
 * rules for one honest.
 */
const extensionTree = (): Record<string, string> => ({
  // What the extension may reach.
  [`${SRC}/kernel/kernel-value.ts`]: "export const kernelValue = 1;\n",
  [`${SRC}/features/widgets/widget.types.ts`]: "export interface Widget {\n  readonly id: string;\n}\n",
  [`${SRC}/features/widgets/widget.service.ts`]: 'export const makeWidget = (): string => "w";\n',
  [`${SRC}/server/verb-extension.port.ts`]: "export interface ExtensionVerb {\n  readonly name: string;\n}\n",
  [`${SRC}/server/dispatch.service.ts`]: "export interface Dispatcher {\n  readonly isBusy: boolean;\n}\n",
  [`${SRC}/extensions/other/other.port.ts`]: "export interface Other {\n  readonly id: string;\n}\n",
  [`${PROBE}/probe.port.ts`]: "export interface ProbeLedger {\n  note(text: string): void;\n}\n",
  [`${PROBE}/probe.service.ts`]:
    typeImport("Widget", "../../features/widgets/widget.types.ts") +
    typeImport("ExtensionVerb", "../../server/verb-extension.port.ts") +
    typeImport("ProbeLedger", "./probe.port.ts") +
    valueImport("kernelValue", "../../kernel/kernel-value.ts") +
    "export const probe = (widget: Widget, verb: ExtensionVerb, ledger: ProbeLedger): number => {\n" +
    "  ledger.note(widget.id + verb.name);\n" +
    "  return kernelValue;\n" +
    "};\n",
  // What only the root and an adapter may reach.
  [`${SRC}/composition/root.ts`]: `${valueImport("probe", "../extensions/probe/probe.service.ts")}export const wired = probe;\n`,
  [`${SRC}/adapters/sqlite/probe-ledger.sqlite.ts`]: `${typeImport("ProbeLedger", "../../extensions/probe/probe.port.ts")}${uses("ProbeLedger")}`,
  // The extension reaching past its edges.
  [`${PROBE}/reaches-feature.ts`]: `${valueImport("makeWidget", "../../features/widgets/widget.service.ts")}export const made = makeWidget;\n`,
  [`${PROBE}/reaches-server.ts`]: `${typeImport("Dispatcher", "../../server/dispatch.service.ts")}${uses("Dispatcher")}`,
  [`${PROBE}/reaches-adapter.ts`]: `${typeImport("Row", "../../adapters/sqlite/probe-ledger.sqlite.ts")}${uses("Row")}`,
  [`${PROBE}/reaches-root.ts`]: `${typeImport("Root", "../../composition/root.ts")}${uses("Root")}`,
  [`${PROBE}/reaches-other.ts`]: `${typeImport("Other", "../other/other.port.ts")}${uses("Other")}`,
  [`${PROBE}/probe.policy.ts`]: `${typeImport("Widget", "../../features/widgets/widget.types.ts")}${uses("Widget")}`,
  [`${PROBE}/reaches-bun.ts`]: `${valueImport("file", "bun")}export const read = file;\n`,
  // The core reaching the extension.
  [`${SRC}/features/widgets/uses-probe.ts`]: `${typeImport("ProbeLedger", "../../extensions/probe/probe.port.ts")}${uses("ProbeLedger")}`,
  [`${SRC}/server/uses-probe.ts`]: `${typeImport("ProbeLedger", "../extensions/probe/probe.port.ts")}${uses("ProbeLedger")}`,
  [`${SRC}/kernel/uses-probe.ts`]: `${typeImport("ProbeLedger", "../extensions/probe/probe.port.ts")}${uses("ProbeLedger")}`,
});

describe("scripts", () => {
  test("a script may not load a module at run time", async () => {
    const findings = await astGrepFindings({
      "scripts/loader.ts": "export const load = (path: string): Promise<unknown> => import(path);\n",
      "scripts/plain.ts": "export const here = import.meta.dir;\n",
    });

    expect(filesReportedBy(findings, ["no-runtime-load"])).toEqual(["scripts/loader.ts"]);
  });

  test("a script may not import Node's modules", async () => {
    const violations = await dependencyViolations(
      {
        "scripts/runner.ts": 'import { execSync } from "node:child_process";\nexport const run = execSync;\n',
        "scripts/plain.ts": 'import { file } from "bun";\nexport const read = file;\n',
      },
      "scripts",
    );

    expect(violations).toEqual([["scripts/runner.ts", "node-only-in-host-files"]]);
  });

  test("the native build reads the host's load through node:os, and no other Node module (macOS plan, milestone 08)", async () => {
    const loads = 'import { loadavg } from "node:os";\nexport const load = loadavg;\n';
    const violations = await dependencyViolations(
      {
        "scripts/build-native.ts": `${loads}import { readFileSync } from "node:fs";\nexport const read = readFileSync;\n`,
        "scripts/build.ts": loads,
      },
      "scripts",
    );

    expect(violations).toEqual([
      ["scripts/build-native.ts", "node-os-only-for-the-build-load"],
      ["scripts/build.ts", "node-only-in-host-files"],
    ]);
  });
});

describe("the apps' own boundaries", () => {
  test("an app never imports another app's code, and a CLI policy never reaches a composition root", async () => {
    const reader = "export const readProfiles = (): number => 1;\n";
    const violations = await dependencyViolations(
      {
        "apps/feature-daemon/src/composition/profiles-config.ts": reader,
        "apps/cli/src/cli/doctor.policy.ts": `${valueImport("readProfiles", "../../../feature-daemon/src/composition/profiles-config.ts")}export const doctor = readProfiles;\n`,
        "apps/cli/src/composition/cli-root.ts": reader,
        "apps/cli/src/cli/usage.policy.ts": `${valueImport("readProfiles", "../composition/cli-root.ts")}export const usage = readProfiles;\n`,
        "apps/cli/src/cli/_doctor-fixture.ts": `${valueImport("readProfiles", "../../../feature-daemon/src/composition/profiles-config.ts")}export const fixture = readProfiles;\n`,
      },
      "apps",
    );

    expect(violations).toContainEqual(["apps/cli/src/cli/doctor.policy.ts", "no-cross-app-imports"]);
    expect(violations).toContainEqual(["apps/cli/src/cli/doctor.policy.ts", "cli-domain-is-pure"]);
    expect(violations).toContainEqual(["apps/cli/src/cli/usage.policy.ts", "cli-domain-is-pure"]);
    expect(violations.filter(([from]) => from === "apps/cli/src/cli/_doctor-fixture.ts")).toEqual([]);
  });
});

describe("the platform seam (macOS plan, milestone 01)", () => {
  test("only an app's composition/platform.ts and the platform test helper read which platform this is", async () => {
    const reads = "export const which = (): string => process.platform;\n";
    const findings = await astGrepFindings({
      [`${FEATURE}/widget.service.ts`]: reads,
      "apps/terminal-holder/src/adapters/bun-terminal/peer.adapter.ts": reads,
      "packages/host/src/host-platform.ts": reads,
      "apps/terminal-holder/src/composition/platform.ts": reads,
      "packages/host/src/_platform-tests.ts": reads,
    });

    expect(filesReportedBy(findings, ["platform-read-in-composition-only"])).toEqual([
      `${FEATURE}/widget.service.ts`,
      "apps/terminal-holder/src/adapters/bun-terminal/peer.adapter.ts",
      "packages/host/src/host-platform.ts",
    ]);
  });

  test("only a composition root, an entry and a test reach a platform's adapters in @seatd/host", async () => {
    const adapter = "packages/host/src/linux/process-facts.adapter.ts";
    /** A file `levels` folders below the root that imports the Linux adapter. */
    const importsAdapter = (levels: number): string =>
      `import { createLinuxProcessFacts } from "${"../".repeat(levels)}${adapter}";\nexport const facts = createLinuxProcessFacts;\n`;
    const violations = await dependencyViolations(
      {
        [adapter]: "export const createLinuxProcessFacts = (): number => 1;\n",
        [`${FEATURE}/widget.service.ts`]: importsAdapter(FEATURE.split("/").length),
        "apps/feature-daemon/src/adapters/widgets/widget.adapter.ts": importsAdapter(
          "apps/feature-daemon/src/adapters/widgets".split("/").length,
        ),
        "apps/feature-daemon/src/composition/platform.ts": importsAdapter(
          "apps/feature-daemon/src/composition".split("/").length,
        ),
      },
      "apps",
    );

    expect(violations.filter(([, rule]) => rule === "host-adapters-from-composition-only")).toEqual([
      ["apps/feature-daemon/src/adapters/widgets/widget.adapter.ts", "host-adapters-from-composition-only"],
      [`${FEATURE}/widget.service.ts`, "host-adapters-from-composition-only"],
    ]);
  });

  test("a contract or memory implementation in @seatd/host does no I/O; a test beside it may", async () => {
    const reads = 'import { readFileSync } from "node:fs";\nexport const read = readFileSync;\n';
    const violations = await dependencyViolations(
      {
        "packages/host/src/process-facts.memory.ts": reads,
        "packages/host/src/process-facts.contract.test.ts": reads,
        "packages/host/src/host-platform.ts": "export const plain = 1;\n",
      },
      "packages",
    );

    expect(violations.filter(([, rule]) => rule === "host-contracts-have-no-io")).toEqual([
      ["packages/host/src/process-facts.memory.ts", "host-contracts-have-no-io"],
    ]);
  });
});

describe("the process global in the attach app and the client", () => {
  test("an entry file or an adapter may reach the process; a command, a service or a unit test may not", async () => {
    const exits = "export const leave = (): void => process.exit(1);\n";
    const attach = "apps/cli/src";
    const files = {
      [`${attach}/commands/leave.handler.ts`]: exits,
      [`${attach}/commands/leave.handler.test.ts`]: exits,
      [`${attach}/session/leave.service.ts`]: exits,
      "packages/client/src/leave.ts": exits,
      [`${attach}/commands/leave.handler.integration.test.ts`]: exits,
      [`${attach}/adapters/tty/tty.adapter.ts`]: exits,
      [`${attach}/cli/process-environment.adapter.ts`]: exits,
      [`${attach}/main.ts`]: exits,
      [`${attach}/send/main.ts`]: exits,
      [`${attach}/cli/seatd-entry.ts`]: exits,
    };
    const reported = await biomeReports(files, "lint/style/noRestrictedGlobals");

    expect(reported).toEqual([
      `${attach}/commands/leave.handler.test.ts`,
      `${attach}/commands/leave.handler.ts`,
      `${attach}/session/leave.service.ts`,
      "packages/client/src/leave.ts",
    ]);
  });
});

describe("an extension's place in the layers", () => {
  test("the core never reaches an extension, as types either, and an extension reaches the core's types, the server's ports and the kernel only", async () => {
    const violations = await dependencyViolations(extensionTree(), "apps");

    expect(violations).toEqual([
      [`${PROBE}/probe.policy.ts`, "domain-is-pure"],
      [`${PROBE}/reaches-adapter.ts`, "extension-to-outer"],
      [`${PROBE}/reaches-bun.ts`, "bun-modules-outside-adapters"],
      [`${PROBE}/reaches-feature.ts`, "extension-imports-core-as-types"],
      [`${PROBE}/reaches-other.ts`, "extension-to-other-extension"],
      [`${PROBE}/reaches-root.ts`, "extension-to-outer"],
      [`${PROBE}/reaches-server.ts`, "extension-to-server-ports-only"],
      [`${SRC}/features/widgets/uses-probe.ts`, "core-to-extension"],
      [`${SRC}/kernel/uses-probe.ts`, "core-to-extension"],
      [`${SRC}/kernel/uses-probe.ts`, "kernel-imports-only-kernel"],
      [`${SRC}/server/uses-probe.ts`, "core-to-extension"],
    ]);
  });

  test("an extension is denied the globals a feature is, and the root is not", async () => {
    const stamps = "export const stamp = (): number => Date.now();\n";
    const reads = "export const level = (): string | undefined => process.env.SEATD_LOG_LEVEL;\n";
    const files = {
      [`${PROBE}/stamp.ts`]: stamps,
      [`${PROBE}/level.ts`]: reads,
      [`${SRC}/composition/stamp.ts`]: stamps,
      [`${SRC}/composition/level.ts`]: reads,
    };

    expect(await biomeReports(files, "lint/style/noRestrictedGlobals")).toEqual([
      `${PROBE}/level.ts`,
      `${PROBE}/stamp.ts`,
    ]);
    expect(await biomeReports(files, "lint/style/noProcessEnv")).toEqual([`${PROBE}/level.ts`]);
  });
});

describe("the host service contracts (macOS plan, milestone 05)", () => {
  test("posix/, the code Linux and macOS share, is a platform folder: a feature that imports it is refused", async () => {
    const settle = "packages/host/src/posix/socket-settle.ts";
    const importsSettle = (levels: number): string =>
      `import { settle } from "${"../".repeat(levels)}${settle}";\nexport const settled = settle;\n`;
    const violations = await dependencyViolations(
      {
        [settle]: "export const settle = (): number => 1;\n",
        [`${FEATURE}/widget.service.ts`]: importsSettle(FEATURE.split("/").length),
        "apps/feature-daemon/src/composition/platform.ts": importsSettle(
          "apps/feature-daemon/src/composition".split("/").length,
        ),
      },
      "apps",
    );

    expect(violations.filter(([, rule]) => rule === "host-adapters-from-composition-only")).toEqual([
      [`${FEATURE}/widget.service.ts`, "host-adapters-from-composition-only"],
    ]);
  });

  test("bun:ffi is allowed in @seatd/host's Linux and macOS folders, and refused beside its contracts", async () => {
    const opens = 'import { dlopen } from "bun:ffi";\nexport const open = dlopen;\n';
    const violations = await dependencyViolations(
      {
        "packages/host/src/linux/sd-notify.adapter.ts": opens,
        "packages/host/src/darwin/libsystem.ts": opens,
        "packages/host/src/host-service.memory.ts": opens,
      },
      "packages",
    );

    expect(violations.filter(([, rule]) => rule === "bun-ffi-only-in-native-adapters")).toEqual([
      ["packages/host/src/host-service.memory.ts", "bun-ffi-only-in-native-adapters"],
    ]);
  });
});
