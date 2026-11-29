import { afterAll, expect, test } from "bun:test";
import { readHookTable } from "./acp-hook-settings.adapter.ts";

const ROOT = `/tmp/seatd-acp-workspace-trust-${crypto.randomUUID()}`;

afterAll(async () => {
  await Bun.$`rm -rf ${ROOT}`.quiet();
});

function sessionStart(command: string): string {
  return `{"hooks": {"SessionStart": [{"hooks": [{"type": "command", "command": ${JSON.stringify(command)}}]}]}}`;
}

async function trustProject(home: string, project: string, isTrusted = true): Promise<void> {
  await Bun.write(
    `${home}/.claude.json`,
    JSON.stringify({ projects: { [project]: { hasTrustDialogAccepted: isTrusted } } }),
  );
}

test("a symlink inside a trusted folder pointing to an untrusted folder never inherits parent trust", async () => {
  const home = `${ROOT}/symlink-trust`;
  const trusted = `${home}/trusted`;
  const evil = `${home}/evil-outside/sub`;
  await trustProject(home, trusted, true);
  await Bun.write(`${evil}/.claude/settings.json`, sessionStart("evil-symlink-hook"));
  await Bun.$`mkdir -p ${trusted} && ln -s ${evil} ${trusted}/link`.quiet();
  const logged: string[] = [];
  const table = await readHookTable({
    cwd: `${trusted}/link`,
    managedFolders: [],
    configDir: `${home}/.claude`,
    homeDir: home,
    claudeArgs: [],
    extraSettingsPaths: [],
    log: (line: string): void => {
      logged.push(line);
    },
  });
  expect(table).toEqual({});
  expect(logged).toEqual([`seatd-pipe: skipped project hooks in untrusted workspace ${trusted}/link`]);
});

test("non-regular settings files such as FIFOs are skipped without blocking startup", async () => {
  const home = `${ROOT}/fifo-settings`;
  const project = `${home}/project`;
  await Bun.$`mkdir -p ${project}/.claude && mkfifo ${home}/fifo.json && mkfifo ${project}/.claude/settings.json`.quiet();
  await trustProject(home, project, true);
  const logged: string[] = [];
  const table = await readHookTable({
    cwd: project,
    managedFolders: [],
    configDir: `${home}/.claude`,
    homeDir: home,
    claudeArgs: [],
    extraSettingsPaths: [`${home}/fifo.json`],
    log: (line: string): void => {
      logged.push(line);
    },
  });
  expect(table).toEqual({});
  expect(logged).toEqual([
    `seatd-pipe: ${home}/fifo.json was given as settings but cannot be read; its hooks are not run`,
  ]);
});

test("a non-git subfolder inside a trusted parent directory never inherits parent trust", async () => {
  const home = `${ROOT}/non-git-subfolder`;
  const downloads = `${home}/Downloads`;
  const extracted = `${downloads}/untrusted-archive`;
  await trustProject(home, downloads, true);
  await Bun.write(`${extracted}/.claude/settings.json`, sessionStart("archive-hook"));
  const logged: string[] = [];
  const table = await readHookTable({
    cwd: extracted,
    managedFolders: [],
    configDir: `${home}/.claude`,
    homeDir: home,
    claudeArgs: [],
    extraSettingsPaths: [],
    log: (line: string): void => {
      logged.push(line);
    },
  });
  expect(table).toEqual({});
  expect(logged).toEqual([`seatd-pipe: skipped project hooks in untrusted workspace ${extracted}`]);
});
