import { readdirSync, rmSync } from "node:fs";
import { ENTRY, env, parent } from "./_managed-launch.ts";

interface Seatless {
  readonly root: string;
  readonly flags?: readonly string[];
  readonly env?: Record<string, string>;
  readonly channel?: number;
  readonly isGroupLeader?: boolean;
}

function launch(program: readonly string[], options: Seatless): Bun.Subprocess<"pipe", "pipe", "pipe"> {
  const channel: number[] = [];
  if (options.channel !== undefined) {
    channel.push(options.channel);
  }
  return Bun.spawn(
    [
      ...[process.execPath, "--no-install", ENTRY, "--no-seat", "--journals", `${options.root}/pipes`],
      ...["--cwd", options.root, ...(options.flags ?? []), "--", ...program],
    ],
    {
      cwd: "/",
      env: { ...env, ...options.env },
      stdio: ["pipe", "pipe", "pipe", ...channel],
      detached: options.isGroupLeader === true,
    },
  );
}

async function inFolder(run: (root: string) => Promise<void>): Promise<void> {
  const root = parent();
  try {
    await run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function journalsIn(root: string): readonly string[] {
  return readdirSync(`${root}/pipes`, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
}

export { inFolder, journalsIn, launch };
