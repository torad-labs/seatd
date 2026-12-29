/** Runs `run` with a database path in a new folder, and removes the folder when it ends. */
export async function withLedger(run: (path: string) => Promise<void> | void): Promise<void> {
  const directory = Bun.spawnSync(["mktemp", "-d", "/tmp/seatd-signals.XXXXXX"]).stdout.toString().trim();
  if (!directory) {
    throw new Error("Missing temporary directory");
  }
  try {
    await run(`${directory}/signals.sqlite`);
  } finally {
    Bun.spawnSync(["rm", "-rf", "--", directory]);
  }
}
