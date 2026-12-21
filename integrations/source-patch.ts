// Keep target sources in the target repository. Recipes contain the new
// lines, not the source they replace. Read the same original blob in both
// directions, so removing a migration never depends on an installer backup.
export async function sourcePatch(recipe: string, root: string, reverse: boolean): Promise<string> {
  function git(...args: string[]) {
    const result = Bun.spawnSync(["git", ...args], {
      cwd: root,
      env: { PATH: Bun.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_NO_LAZY_FETCH: "1" },
      stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    if (!result.success) throw Error(result.stderr.toString().trim() || "Missing target source blob");
    return result.stdout.toString();
  }

  const lines: string[] = [];
  let source: string[] = [];
  let cursor = 0;
  for (const row of (await Bun.file(recipe).text()).trimEnd().split("\n")) {
    const file = /^file (\S+) ([a-f0-9]{40}) ([a-f0-9]{40})$/.exec(row);
    if (file) {
      const [, path, before, after] = file;
      const actual = git("hash-object", "--no-filters", "--", path).trim();
      if (actual !== (reverse ? after : before)) throw Error("Target source changed: " + path);
      source = git("cat-file", "blob", before).split("\n");
      lines.push(`diff --git a/${path} b/${path}`, `index ${before}..${after} 100644`, `--- a/${path}`, `+++ b/${path}`);
      continue;
    }
    const hunk = /^@@ -(\d+),\d+ \+\d+,\d+ @@$/.exec(row);
    if (hunk) {
      cursor = Number(hunk[1]) - 1;
      lines.push(row);
    } else if (row.startsWith("+")) {
      lines.push(row);
    } else {
      // =N preserves N original lines as context; -N removes N.
      if (!/^[=-]\d+$/.test(row)) throw Error("Invalid source edit");
      const end = cursor + Number(row.slice(1));
      if (end > source.length) throw Error("Edit exceeds target file");
      const prefix = row[0] === "=" ? " " : "-";
      while (cursor < end) lines.push(prefix + source[cursor++]);
    }
  }
  return lines.join("\n") + "\n";
}

if (import.meta.main) {
  const [recipe, root, mode] = Bun.argv.slice(2);
  await Bun.stdout.write(await sourcePatch(recipe, root, mode === "--remove" || mode === "--check-remove"));
}
