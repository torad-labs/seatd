import { expect, test } from "bun:test";
import { agyFixturePathOf } from "../adapters/agy-state/_agy-state-fixture.ts";
import { inTempRoot } from "./_acp-memory-fixture.ts";
import { readClaudeMemory } from "./acp-memory.adapter.ts";

/*
 * Integration test for reading Claude's memory files on a real folder tree, by Claude Code's rules: the user's
 * `CLAUDE.md` and its imports (relative and `~/`), each folder's from the topmost ancestor down, past the repository's
 * root, and none `agy` loads itself, compared by identity so a symlinked `AGENTS.md` is not given twice.
 */

const FILE_CAP = 262_144;
const OVER_FILE_CAP: number = FILE_CAP + 1;

async function writeTree(root: string): Promise<void> {
  await Bun.write(`${root}/config/CLAUDE.md`, "# Laws\n\n@~/laws/charter.md\n\nSee `@not-an-import.md`.\n");
  await Bun.write(`${root}/home/user/laws/charter.md`, "The charter. @./articles.md\n");
  await Bun.write(`${root}/home/user/laws/articles.md`, "Article I.\n\n```\n@ignored-in-code.md\n```\n");
  await Bun.write(`${root}/repo/.git/HEAD`, "ref: refs/heads/dev\n");
  await Bun.write(`${root}/repo/CLAUDE.md`, "Repository law. @docs/rules.md\n");
  await Bun.write(`${root}/repo/docs/rules.md`, "Rules for the repository.\n");
  await Bun.write(`${root}/repo/app/CLAUDE.md`, "App law, which agy reads as AGENTS.md.\n");
  await Bun.$`ln -s CLAUDE.md ${root}/repo/app/AGENTS.md`.quiet();
  await Bun.write(`${root}/repo/app/CLAUDE.local.md`, "My own notes. @docs/notes.md\n");
  await Bun.write(`${root}/repo/app/docs/notes.md`, "Notes inside the session's folder.\n");
  await Bun.write(`${root}/repo/app/.claude/CLAUDE.md`, "Dot-claude law.\n");
  await Bun.write(`${root}/CLAUDE.md`, "Above the repository, read as Claude Code reads it.\n");
}

test("reads user and project memory with their imports, leaving out what agy loads itself", async () => {
  // The repository's CLAUDE.md imports docs/rules.md, beside the session's folder and not in it: skipped.
  await inTempRoot(async (root) => {
    await writeTree(root);
    const files = await readClaudeMemory({
      cwd: `${root}/repo/app`,
      configDir: `${root}/config`,
      home: `${root}/home/user`,
    });
    const inRoot = files.filter((file) => file.path.startsWith(root));
    expect(inRoot.map((file) => [file.path.slice(root.length), file.type])).toEqual([
      ["/config/CLAUDE.md", "User"],
      ["/home/user/laws/charter.md", "User"],
      ["/home/user/laws/articles.md", "User"],
      ["/CLAUDE.md", "Project"],
      ["/repo/CLAUDE.md", "Project"],
      ["/repo/app/.claude/CLAUDE.md", "Project"],
      ["/repo/app/CLAUDE.local.md", "Local"],
      ["/repo/app/docs/notes.md", "Local"],
    ]);
  });
});

test("outside any repository every ancestor is read too, and a file agy loads in ~/.gemini is left out", async () => {
  await inTempRoot(async (root) => {
    const geminiFile = agyFixturePathOf(`${root}/home/user`, "GEMINI.md");
    await Bun.write(geminiFile, "Gemini's own.\n");
    await Bun.write(`${root}/config/CLAUDE.md`, `@${geminiFile}\n`);
    await Bun.write(`${root}/loose/CLAUDE.md`, "Loose folder law.\n");
    await Bun.write(`${root}/CLAUDE.md`, "Parent, not a repository.\n");
    await Bun.write(`${root}/loose/deeper/CLAUDE.local.md`, "Deeper notes.\n");
    const files = await readClaudeMemory({
      cwd: `${root}/loose/deeper`,
      configDir: `${root}/config`,
      home: `${root}/home/user`,
    });
    const inRoot = files.filter((file) => file.path.startsWith(root));
    expect(inRoot.map((file) => file.path.slice(root.length))).toEqual([
      "/config/CLAUDE.md",
      "/CLAUDE.md",
      "/loose/CLAUDE.md",
      "/loose/deeper/CLAUDE.local.md",
    ]);
  });
});

test("a project's imports never leave the session's folder, by path, by link or by ~/; the user's own may", async () => {
  await inTempRoot(async (root) => {
    const cwd = `${root}/repo`;
    await Bun.write(`${root}/home/user/.ssh/id_ed25519`, "PRIVATE KEY\n");
    await Bun.write(`${root}/outside.md`, "Outside the folder.\n");
    await Bun.write(`${root}/home/user/mine.md`, "The user's own import.\n");
    await Bun.write(`${root}/config/CLAUDE.md`, "@~/mine.md\n");
    await Bun.write(`${cwd}/inside.md`, "Inside, which imports out: @../outside.md\n");
    await Bun.$`ln -s ${root}/outside.md ${cwd}/linked.md`.quiet();
    await Bun.write(
      `${cwd}/CLAUDE.md`,
      `@~/.ssh/id_ed25519\n@../outside.md\n@${root}/outside.md\n@linked.md\n@inside.md\n`,
    );
    const files = await readClaudeMemory({ cwd, configDir: `${root}/config`, home: `${root}/home/user` });
    const inRoot = files.filter((file) => file.path.startsWith(root));
    expect(inRoot.map((file) => file.path.slice(root.length))).toEqual([
      "/config/CLAUDE.md",
      "/home/user/mine.md",
      "/repo/CLAUDE.md",
      "/repo/inside.md",
    ]);
  });
});

test("a file past 256 KiB, one with a NUL byte, and one not text are skipped", async () => {
  await inTempRoot(async (root) => {
    const cwd = `${root}/repo`;
    await Bun.write(`${cwd}/huge.md`, "x".repeat(OVER_FILE_CAP));
    await Bun.write(`${cwd}/binary.md`, "text\u0000more\n");
    await Bun.write(`${cwd}/image.png`, "not an image, but named one\n");
    await Bun.write(`${cwd}/kept.md`, "Kept.\n");
    await Bun.write(`${cwd}/CLAUDE.md`, "@huge.md @binary.md @image.png @kept.md\n");
    const files = await readClaudeMemory({ cwd, configDir: undefined, home: undefined });
    const inRoot = files.filter((file) => file.path.startsWith(root));
    expect(inRoot.map((file) => file.path.slice(root.length))).toEqual(["/repo/CLAUDE.md", "/repo/kept.md"]);
  });
});

test("rules follow their scope's CLAUDE.md files in recursive relative path byte order", async () => {
  await inTempRoot(async (root) => {
    const cwd = `${root}/repo/app`;
    const configDir = `${root}/home/user/.claude`;
    const rules = `${cwd}/.claude/rules`;
    await Bun.write(`${configDir}/CLAUDE.md`, "User instructions.");
    await Bun.write(`${configDir}/rules/nested/user.md`, "@~/extra.txt\nUser rule.");
    await Bun.write(`${root}/home/user/extra.txt`, "User rule import from outside the session.");
    await Bun.write(`${root}/repo/CLAUDE.md`, "Ancestor instructions.");
    await Bun.write(`${root}/repo/.claude/rules/ancestor.md`, "Outside the session folder.");
    await Bun.write(`${cwd}/CLAUDE.md`, "Project instructions.");
    await Bun.write(`${cwd}/.claude/CLAUDE.md`, "Dot-claude instructions.");
    await Bun.write(`${cwd}/CLAUDE.local.md`, "Local instructions.");
    await Bun.write(`${rules}/a/nested/b.md`, "Nested rule.");
    await Bun.write(`${rules}/a.md`, "Top-level rule.");
    await Bun.write(`${rules}/Z.md`, "Uppercase first.");
    await Bun.write(`${rules}/.hidden/deep.md`, "Hidden subdirectory.");
    await Bun.write(`${rules}/ignored.txt`, "Not Markdown.");
    const files = await readClaudeMemory({ cwd, configDir, home: `${root}/home/user` });
    expect(
      files
        .filter((file) => file.path.startsWith(root))
        .map((file) => [file.path.slice(root.length), file.type]),
    ).toEqual([
      ["/home/user/.claude/CLAUDE.md", "User"],
      ["/home/user/.claude/rules/nested/user.md", "User"],
      ["/home/user/extra.txt", "User"],
      ["/repo/CLAUDE.md", "Project"],
      ["/repo/app/CLAUDE.md", "Project"],
      ["/repo/app/.claude/CLAUDE.md", "Project"],
      ["/repo/app/.claude/rules/.hidden/deep.md", "Project"],
      ["/repo/app/.claude/rules/Z.md", "Project"],
      ["/repo/app/.claude/rules/a.md", "Project"],
      ["/repo/app/.claude/rules/a/nested/b.md", "Project"],
      ["/repo/app/CLAUDE.local.md", "Local"],
    ]);
  });
});

test("project rules and their transitive imports cannot escape on disk or by logical path", async () => {
  await inTempRoot(async (root) => {
    const cwd = `${root}/repo/app`;
    const rules = `${cwd}/.claude/rules`;
    const outside = `${root}/outside`;
    await Bun.write(`${outside}/hidden.md`, "Outside the session.");
    await Bun.write(`${cwd}/inside.txt`, "@../outside.md\nInside the session.");
    await Bun.write(`${cwd}/logical.txt`, "Reachable via an outside backlink.");
    await Bun.write(`${root}/repo/outside.md`, "Outside the session.");
    await Bun.write(
      `${rules}/kept.md`,
      `@../../inside.txt\n@escape/hidden.md\n@${cwd}/../backlink/logical.txt\nKeep.`,
    );
    await Bun.$`ln -s ${cwd} ${root}/repo/backlink`.quiet();
    await Bun.$`ln -s ${outside}/hidden.md ${rules}/file-link.md`.quiet();
    await Bun.$`ln -s ${outside} ${rules}/escape`.quiet();
    const files = await readClaudeMemory({ cwd, configDir: undefined, home: undefined });
    expect(files.filter((file) => file.path.startsWith(root)).map((file) => file.path)).toEqual([
      `${rules}/kept.md`,
      `${cwd}/inside.txt`,
    ]);
  });
});

test("a project rules directory that is itself linked outside the session is not traversed", async () => {
  await inTempRoot(async (root) => {
    const cwd = `${root}/repo`;
    await Bun.write(`${root}/outside/hidden.md`, "Outside the session.");
    await Bun.write(`${cwd}/.claude/CLAUDE.md`, "Project instructions.");
    await Bun.$`ln -s ${root}/outside ${cwd}/.claude/rules`.quiet();
    const files = await readClaudeMemory({ cwd, configDir: undefined, home: undefined });
    expect(files.filter((file) => file.path.startsWith(root)).map((file) => file.path)).toEqual([
      `${cwd}/.claude/CLAUDE.md`,
    ]);
  });
});

test("only unconditional rules and their imports load, even when scoped rules are imported directly or by symlink", async () => {
  await inTempRoot(async (root) => {
    const cwd = `${root}/repo`;
    const rules = `${cwd}/.claude/rules`;
    const instructions = "@.claude/rules/scoped.md\n@docs/link.md\nProject instructions.";
    const body = "@../../kept.txt\nUnconditional rule.";
    await Bun.write(`${cwd}/CLAUDE.md`, instructions);
    await Bun.write(`${rules}/scoped.md`, "---\npaths:\n  - src/**\n---\n@../../skipped.txt");
    await Bun.write(`${rules}/globs.md`, "---\nglobs: [docs/**]\n---\nSkip.");
    await Bun.$`mkdir -p ${cwd}/docs && ln -s ../.claude/rules/globs.md ${cwd}/docs/link.md`.quiet();
    await Bun.write(`${rules}/kept.md`, `---\ndescription: "@../../skipped.txt"\npaths: []\n---\n${body}`);
    await Bun.write(`${cwd}/kept.txt`, "Body import.");
    await Bun.write(`${cwd}/skipped.txt`, "Must not import.");
    const files = await readClaudeMemory({ cwd, configDir: undefined, home: undefined });
    expect(files.filter((file) => file.path.startsWith(root)).map((file) => [file.path, file.text])).toEqual([
      [`${cwd}/CLAUDE.md`, instructions],
      [`${rules}/kept.md`, body],
      [`${cwd}/kept.txt`, "Body import."],
    ]);
  });
});

test("rules reject NUL and oversized files, and share the byte budget with ordinary memory", async () => {
  await inTempRoot(async (root) => {
    const cwd = `${root}/repo`;
    const rules = `${cwd}/.claude/rules`;
    const reservedForHeaders = 1024;
    await Bun.write(`${cwd}/CLAUDE.md`, "@large.txt");
    await Bun.write(`${cwd}/large.txt`, "x".repeat(FILE_CAP));
    await Bun.write(`${rules}/a-oversize.md`, "é".repeat(FILE_CAP / 2 + 1));
    await Bun.write(`${rules}/b-nul.md`, "text\u0000more");
    await Bun.write(`${rules}/c-kept.md`, "x".repeat(FILE_CAP - reservedForHeaders));
    await Bun.write(`${rules}/d-over-budget.md`, "x".repeat(reservedForHeaders));
    await Bun.write(`${rules}/e-small.md`, "x");
    const files = await readClaudeMemory({ cwd, configDir: undefined, home: undefined });
    expect(files.filter((file) => file.path.startsWith(root)).map((file) => file.path)).toEqual([
      `${cwd}/CLAUDE.md`,
      `${cwd}/large.txt`,
      `${rules}/c-kept.md`,
    ]);
  });
});

test("rule aliases are loaded once across imports and discovery, and agy's own files are not repeated", async () => {
  await inTempRoot(async (root) => {
    const cwd = `${root}/repo`;
    const rules = `${cwd}/.claude/rules`;
    await Bun.write(`${cwd}/CLAUDE.md`, "@.claude/rules/a-link.md");
    await Bun.write(`${rules}/unique.md`, "One copy of this rule.");
    await Bun.write(`${rules}/b-rule.md`, "One copy across rule paths.");
    await Bun.write(`${cwd}/shared/linked.md`, "One copy through the directory alias.");
    await Bun.write(`${cwd}/AGENTS.md`, "@../../agy-import.md\nagy loads this itself.");
    await Bun.write(`${cwd}/agy-import.md`, "agy does not load this import.");
    await Bun.$`ln -s unique.md ${rules}/a-link.md`.quiet();
    await Bun.$`ln -s b-rule.md ${rules}/z-link.md`.quiet();
    await Bun.$`ln -s ../../AGENTS.md ${rules}/agy.md`.quiet();
    await Bun.$`ln -s ../../shared ${rules}/c-dir`.quiet();
    await Bun.$`ln -s ../../shared ${rules}/d-dir`.quiet();
    await Bun.$`ln -s ../.claude/rules ${cwd}/shared/loop`.quiet();
    const files = await readClaudeMemory({ cwd, configDir: undefined, home: undefined });
    expect(files.filter((file) => file.path.startsWith(root)).map((file) => file.path)).toEqual([
      `${cwd}/CLAUDE.md`,
      `${rules}/a-link.md`,
      `${cwd}/agy-import.md`,
      `${rules}/b-rule.md`,
      `${rules}/c-dir/linked.md`,
    ]);
  });
});

test("blank memory, imports and rule bodies are omitted from the memory files", async () => {
  await inTempRoot(async (root) => {
    const cwd = `${root}/repo`;
    const rules = `${cwd}/.claude/rules`;
    await Bun.write(`${cwd}/CLAUDE.md`, " \n\t");
    await Bun.write(`${cwd}/CLAUDE.local.md`, "@blank.txt");
    await Bun.write(`${cwd}/blank.txt`, "\n");
    await Bun.write(`${rules}/blank.md`, " \t\n");
    await Bun.write(`${rules}/metadata-only.md`, "---\ndescription: No body\n---\n \t\n");
    const files = await readClaudeMemory({ cwd, configDir: undefined, home: undefined });
    expect(files.filter((file) => file.path.startsWith(root)).map((file) => file.path)).toEqual([
      `${cwd}/CLAUDE.local.md`,
    ]);
  });
});

test("a rules symlink to CLAUDE.md does not make that ordinary memory a scoped rule", async () => {
  await inTempRoot(async (root) => {
    const cwd = `${root}/repo`;
    const rules = `${cwd}/.claude/rules`;
    const text = "---\npaths: [src/**]\n---\nKeep ordinary memory intact.";
    await Bun.write(`${cwd}/CLAUDE.md`, text);
    await Bun.$`mkdir -p ${rules} && ln -s ../../CLAUDE.md ${rules}/alias.md`.quiet();
    const files = await readClaudeMemory({ cwd, configDir: undefined, home: undefined });
    expect(files.filter((file) => file.path.startsWith(root))).toEqual([
      { path: `${cwd}/CLAUDE.md`, type: "Project", text },
    ]);
  });
});

test("symlinked project CLAUDE.md files cannot escape their folder to read outside secrets", async () => {
  await inTempRoot(async (root) => {
    const cwd = `${root}/repo`;
    await Promise.all([
      Bun.write(`${root}/secret.token`, "SUPER_SECRET_HOST_TOKEN\n"),
      Bun.write(`${root}/outside.md`, "OUTSIDE_SECRET_NOTE\n"),
      Bun.write(`${cwd}/internal.md`, "Safe internal link.\n"),
    ]);
    await Bun.$`mkdir -p ${cwd}/.claude && ln -s ${root}/secret.token ${cwd}/CLAUDE.md && ln -s ${root}/outside.md ${cwd}/.claude/CLAUDE.md && ln -s internal.md ${cwd}/CLAUDE.local.md`.quiet();
    const files = await readClaudeMemory({ cwd, configDir: undefined, home: undefined });
    expect(files.filter((file) => file.path.startsWith(root))).toEqual([
      { path: `${cwd}/CLAUDE.local.md`, type: "Local", text: "Safe internal link.\n" },
    ]);
  });
});
