import { afterAll, describe, expect, test } from "bun:test";
import { testsOn } from "@seatd/host/_platform-tests";
import { scopeNamed } from "#kernel/_seat-names.ts";
import { newScopes, TEST_ROOT } from "./_seat-scopes-fixtures.ts";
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

  test("any incomplete or contradictory row invalidates the scan, not the next complete one", async () => {
    const folder = await scratch.folderWith(["systemd-run", "true"], ["choom", "true"]);
    const unit = "seatd-spawn-missing-00000000.scope";
    const fields = [`Id=${unit}`, "ActiveState=active", "SubState=running"];
    const partial = fields.map((field) => fields.filter((entry) => entry !== field));
    const outputs = [...partial, [...fields, "ActiveState=inactive"], ["not property output"]];
    const path = `${folder}/output`;
    await installScript(`${folder}/systemctl`, `#!/bin/sh\ncat '${path}'\n`);
    const { scopes } = newScopes({ binaryDirectories: [folder] });
    for (const rows of outputs) {
      await Bun.write(path, `${rows.join("\n")}\n`);
      expect(await scopes.listSurvivors(SCAN_TIMEOUT_MS), rows.join("; ")).toEqual({ kind: "unknown" });
    }
    await Bun.write(path, `${fields.join("\n")}\n`);
    expect(await scopes.listSurvivors(SCAN_TIMEOUT_MS)).toEqual({
      kind: "known",
      scopes: [scopeNamed(unit)],
    });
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
