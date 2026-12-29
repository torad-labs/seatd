function makeScratchFolder(prefix: string): string {
  const mk = Bun.spawnSync(["mktemp", "-d", `/tmp/${prefix}-XXXXXX`], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  if (mk.exitCode !== 0) {
    throw new Error(`mktemp failed: ${mk.stderr.toString()}`);
  }
  return mk.stdout.toString().trim();
}

function removeScratchFolder(folder: string): void {
  Bun.spawnSync(["rm", "-rf", "--", folder], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
}

function makeEnvRecord(entries: readonly (readonly [string, string | undefined])[]): Record<string, string> {
  const pairs: [string, string][] = [];
  for (const [envName, envVal] of entries) {
    if (envVal !== undefined) {
      pairs.push([envName, envVal]);
    }
  }
  return Object.fromEntries(pairs);
}

export { makeEnvRecord, makeScratchFolder, removeScratchFolder };
