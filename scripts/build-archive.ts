const PACK_RELEASE = Bun.fileURLToPath(new URL("pack-release.sh", import.meta.url));
const CHECK_INTEL_BUILD = Bun.fileURLToPath(new URL("check-intel-build.sh", import.meta.url));

interface ArchivePlan {
  readonly name: string;
  readonly pipeName: string | undefined;
  readonly isIntel: boolean;
  buildIn(folder: string): Promise<boolean>;
  removeFolder(folder: string): Promise<void>;
}

async function run(command: string[]): Promise<number> {
  return await Bun.spawn(command, { stdout: "inherit", stderr: "inherit" }).exited;
}

/** Pack only this build's outputs, and never pack Intel artifacts that haven't passed the smoke. */
async function buildArchive(out: string, plan: ArchivePlan): Promise<number> {
  const release = `${out}/.release-${crypto.randomUUID()}`;
  try {
    if (!(await plan.buildIn(release))) {
      return 1;
    }
    if (plan.isIntel) {
      const checked = await run([CHECK_INTEL_BUILD, release, "--archive"]);
      if (checked !== 0) {
        return checked;
      }
    }
    const command = [PACK_RELEASE, release, plan.name, out];
    if (plan.pipeName !== undefined) {
      command.push(plan.pipeName);
    }
    return await run(command);
  } finally {
    await plan.removeFolder(release);
  }
}

export { buildArchive };
