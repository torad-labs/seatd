import { expect, test } from "bun:test";
import { agyFixturePathOf, agyFixtureRootOf } from "../adapters/agy-state/_agy-state-fixture.ts";
import { inTempRoot } from "./_acp-memory-fixture.ts";
import { createTranslatorAgyState } from "./acp-agy-state.adapter.ts";
import { readClaudeMemory } from "./acp-memory.adapter.ts";

const SCOPED_RULE = "---\npaths: [src/**]\n---\nNot for global memory.";

test("the real path of a rule found through a linked rules folder cannot import it globally", async () => {
  await inTempRoot(async (root) => {
    const cwd = `${root}/repo`;
    await Bun.write(`${cwd}/CLAUDE.md`, "@shared/scoped.md");
    await Bun.write(`${cwd}/shared/scoped.md`, SCOPED_RULE);
    await Bun.$`mkdir -p ${cwd}/.claude && ln -s ../shared ${cwd}/.claude/rules`.quiet();
    const files = await readClaudeMemory({ cwd, configDir: undefined, home: undefined });
    expect(files.filter((file) => file.path.startsWith(root)).map((file) => file.path)).toEqual([
      `${cwd}/CLAUDE.md`,
    ]);
  });
});

test("importing a linked rule by its target name still respects the rule's scope", async () => {
  await inTempRoot(async (root) => {
    const cwd = `${root}/repo`;
    const rules = `${cwd}/.claude/rules`;
    await Bun.write(`${cwd}/CLAUDE.md`, "@notes.md");
    await Bun.write(`${cwd}/notes.md`, SCOPED_RULE);
    await Bun.$`mkdir -p ${rules} && ln -s ../../notes.md ${rules}/n.md`.quiet();
    const files = await readClaudeMemory({ cwd, configDir: undefined, home: undefined });
    expect(files.filter((file) => file.path.startsWith(root)).map((file) => file.path)).toEqual([
      `${cwd}/CLAUDE.md`,
    ]);
  });
});

test("a 256 KiB rule with an unclosed opener and many blank lines loads without stalling", async () => {
  await inTempRoot(async (root) => {
    const cwd = `${root}/repo`;
    const path = `${cwd}/.claude/rules/unclosed.md`;
    const fileBytes = 262_144;
    const maxLoadMs = 1000;
    const opening = "---\n";
    const blankLine = " \n";
    const text = opening + blankLine.repeat((fileBytes - opening.length) / blankLine.length);
    await Bun.write(path, text);
    const started = performance.now();
    const files = await readClaudeMemory({ cwd, configDir: undefined, home: undefined });
    expect(performance.now() - started).toBeLessThan(maxLoadMs);
    expect(files.find((file) => file.path === path)?.text).toBe(text);
  });
});

test.each(["session", "off"] as const)(
  "Claude memory refuses credential aliases under a linked Gemini root (%s)",
  async (mode) => {
    await inTempRoot(async (root) => {
      const home = `${root}/home`;
      const cwd = `${home}/project/worktree`;
      const configDir = `${home}/claude`;
      const target = `${root}/dotfiles/gemini`;
      const credentials = "oauth_creds.json";
      const userMemory = `${configDir}/CLAUDE.md`;
      await Bun.write(`${target}/${credentials}`, '{"synthetic":"test only"}');
      await Bun.write(userMemory, "Keep this memory.\n@~/creds-alias.md\n");
      await Bun.$`mkdir -p ${cwd} && ln -s ${target} ${agyFixtureRootOf(home)}`.quiet();
      const linkedCredentials = agyFixturePathOf(home, credentials);
      await Bun.$`ln -s ${linkedCredentials} ${cwd}/CLAUDE.md`.quiet();
      await Bun.$`ln -s ${linkedCredentials} ${home}/creds-alias.md`.quiet();
      const agy = createTranslatorAgyState(home, mode);
      const files = await readClaudeMemory({ home, cwd, configDir, agy });
      expect(files.filter((file) => file.path.startsWith(root)).map((file) => file.path)).toEqual([
        userMemory,
      ]);
    });
  },
);
