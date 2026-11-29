import { afterEach, expect, test } from "bun:test";
import { resolveInstalledClaudeVersion } from "./acp-version.adapter.ts";

/*
 * Integration test for `acp-version.adapter.ts`: verifies Desktop bundle version directories take precedence
 * over standalone CLI versions so a newer CLI update never triggers Desktop's launcher mismatch warning.
 */

const scratchDirs: string[] = [];

afterEach(async () => {
  await Promise.all(scratchDirs.splice(0).map((dir) => Bun.$`rm -rf ${dir}`.quiet()));
});

test("prefers Desktop bundle version over newer CLI version and falls back to CLI when bundle is absent", async () => {
  const home = `/tmp/seatd-ver-test-${crypto.randomUUID()}`;
  scratchDirs.push(home);
  await Bun.write(`${home}/.config/claude-splice/Claude-3p/claude-code/2.1.330/claude`, "");
  await Bun.write(`${home}/.local/share/claude/versions/2.1.331`, "");

  expect(await resolveInstalledClaudeVersion(Object.fromEntries([["HOME", home]]))).toBe("2.1.330");

  const cliOnlyHome = `/tmp/seatd-ver-cli-${crypto.randomUUID()}`;
  scratchDirs.push(cliOnlyHome);
  await Bun.write(`${cliOnlyHome}/.local/share/claude/versions/2.1.331`, "");
  await Bun.write(`${cliOnlyHome}/.local/share/claude/versions/2.1.329`, "");

  expect(await resolveInstalledClaudeVersion(Object.fromEntries([["HOME", cliOnlyHome]]))).toBe("2.1.331");
});
