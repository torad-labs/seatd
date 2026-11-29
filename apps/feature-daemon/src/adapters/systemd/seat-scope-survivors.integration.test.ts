import { afterAll, describe, expect, test } from "bun:test";
import { testsOn } from "@seatd/host/_platform-tests";
import { newScopes, scopeNamed, TEST_ROOT } from "./_seat-scopes-fixtures.ts";
import {
  canStartRealScopes,
  installScript,
  SCAN_TIMEOUT_MS,
  SLEEP_FOREVER,
  scopesFound,
  scratchFolders,
  showScope,
  startInScope,
  stopLeftoverScopes,
  stopScope,
} from "./_seat-scopes-host.ts";
import { rootTagOf } from "./seat-scope-units.ts";

const CASE_TIMEOUT_MS = 20_000;
const CONTROL_OUTPUT_CAP_BYTES = 262_144;
const scratch = scratchFolders();
afterAll(scratch.removeAll);

describe("systemd seat scopes: survivor properties", () => {
  test("counts only active, running scopes regardless of property order", async () => {
    const folder = await scratch.folderWith(["systemd-run", "true"], ["choom", "true"]);
    await installScript(
      `${folder}/systemctl`,
      `#!/bin/sh
printf '%s\\n' 'SubState=running' 'Id=seatd-spawn-live-00000000.scope' 'ActiveState=active' '' 'Id=seatd-spawn-dying-00000000.scope' 'ActiveState=deactivating' 'SubState=stop-sigterm' '' 'Id=seatd-spawn-dead-00000000.scope' 'ActiveState=inactive' 'SubState=dead'
`,
    );
    const { scopes } = newScopes({ binaryDirectories: [folder] });
    expect(await scopes.listSurvivors(SCAN_TIMEOUT_MS)).toEqual({
      kind: "known",
      scopes: [scopeNamed("seatd-spawn-live-00000000.scope")],
    });
  });

  test.each([
    ["Id=seatd-spawn-missing-00000000.scope", "ActiveState=active"].join("\\n"),
    ["Id=seatd-spawn-missing-00000000.scope", "SubState=running"].join("\\n"),
    "ActiveState=active\\nSubState=running",
    [
      "Id=seatd-spawn-duplicate-00000000.scope",
      "ActiveState=active",
      "ActiveState=inactive",
      "SubState=running",
    ].join("\\n"),
    "not property output",
  ])("incomplete or ambiguous property output leaves capacity unknown: %s", async (output) => {
    const folder = await scratch.folderWith(["systemd-run", "true"], ["choom", "true"]);
    await installScript(`${folder}/systemctl`, `#!/bin/sh\nprintf '%b\\n' '${output}'\n`);
    const { scopes } = newScopes({ binaryDirectories: [folder] });
    expect(await scopes.listSurvivors(SCAN_TIMEOUT_MS)).toEqual({ kind: "unknown" });
  });
});

describe("systemd seat scopes: survivors of a root", () => {
  test("counts the scopes its own root started, and those that name no root only for the default root", async () => {
    const other = rootTagOf("/tmp/seatd-another-root");
    const folder = await scratch.folderWith(["systemd-run", "true"], ["choom", "true"]);
    const units = [
      `seatd-spawn-own-00000000_${TEST_ROOT.tag}.scope`,
      `seatd-spawn-theirs-00000000_${other}.scope`,
    ];
    const rows = [...units, "seatd-spawn-old-00000000.scope"].flatMap((unit) => [
      `Id=${unit}`,
      "ActiveState=active",
      "SubState=running",
      "",
    ]);
    await installScript(
      `${folder}/systemctl`,
      `#!/bin/sh\nprintf '%s\\n' ${rows.map((row) => `'${row}'`).join(" ")}\n`,
    );
    const forDefault = newScopes({ binaryDirectories: [folder] }).scopes;
    const forAnother = newScopes({
      binaryDirectories: [folder],
      root: { tag: other, isDefault: false },
    }).scopes;
    expect(await forDefault.listSurvivors(SCAN_TIMEOUT_MS)).toEqual({
      kind: "known",
      scopes: [scopeNamed(units[0] ?? ""), scopeNamed("seatd-spawn-old-00000000.scope")],
    });
    expect(await forAnother.listSurvivors(SCAN_TIMEOUT_MS)).toEqual({
      kind: "known",
      scopes: [scopeNamed(units[1] ?? "")],
    });
  });
});

testsOn("linux", () => {
  // What a dead run of the real-scope cases left, which only systemd can stop.
  afterAll(stopLeftoverScopes);
  describe.skipIf(!canStartRealScopes())("survivor counting with long command descriptions", () => {
    test(
      "counts every live scope even when their prompt descriptions together exceed the output cap",
      async () => {
        const { scopes } = newScopes();
        const running: Awaited<ReturnType<typeof startInScope>>[] = [];
        const promptBytes = 96_000;
        const scopeCount = 3;
        try {
          for (let index = 0; index < scopeCount; index += 1) {
            running.push(
              await startInScope(scopes, {
                name: `long-prompt-${index}`,
                script: `# ${"p".repeat(promptBytes)}\n${SLEEP_FOREVER}`,
              }),
            );
          }
          const descriptions = await Promise.all(
            running.map(({ scope }) => showScope(scope, ["Description"])),
          );
          expect(
            descriptions.reduce((bytes, value) => bytes + (value.Description?.length ?? 0), 0),
          ).toBeGreaterThan(CONTROL_OUTPUT_CAP_BYTES);

          const survivors = await scopesFound(scopes);
          expect(survivors.filter((scope) => running.some((seat) => seat.scope === scope))).toHaveLength(
            scopeCount,
          );
        } finally {
          await Promise.all(running.map((seat) => stopScope(scopes, seat)));
        }
      },
      CASE_TIMEOUT_MS,
    );
  });
});
