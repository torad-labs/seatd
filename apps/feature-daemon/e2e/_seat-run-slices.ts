const DROP_IN_SUFFIX_LENGTH = 2;

/**
 * Finds matching `app-seatd-<run>*.slice.d` drop-in folders inside one systemd control directory, reverts their slices,
 * and removes any remaining folders, answering how many folders were cleaned.
 */
async function removeRunDropIns(controlFolder: string, run: string): Promise<number> {
  const dropIns = await Array.fromAsync(
    new Bun.Glob(`app-seatd-${run}*.slice.d`).scan({ cwd: controlFolder, onlyFiles: false }),
  ).catch((error: unknown) => {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return [];
    }
    throw error;
  });
  if (dropIns.length > 0) {
    const slices = dropIns.map((name) => name.slice(0, -DROP_IN_SUFFIX_LENGTH));
    await Bun.spawn(["systemctl", "--user", "revert", ...slices]).exited;
    await Bun.spawn(["rm", "-rf", "--", ...dropIns.map((name) => `${controlFolder}/${name}`)]).exited;
  }
  return dropIns.length;
}

/**
 * Stops only this run's units and removes only its files: its one outer slice, `app-seatd-<run>.slice`, which stops
 * every slice and scope inside it, and any runtime or persistent `user.control` drop-ins `systemctl set-property`
 * wrote for its slices. It does nothing where there is no `systemctl`.
 */
async function stopRunSlices(run: string): Promise<void> {
  // A host without systemd (a Mac) started no slice, so there is nothing to stop and no drop-in written.
  if (Bun.which("systemctl") === null) {
    return;
  }
  await Bun.spawn(["systemctl", "--user", "stop", `app-seatd-${run}.slice`]).exited;
  const runtimeControl = `${Bun.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid?.()}`}/systemd/user.control`;
  const configBase = Bun.env.XDG_CONFIG_HOME ?? `${Bun.env.HOME ?? "/nonexistent"}/.config`;
  const persistentControl = `${configBase}/systemd/user.control`;
  const [removedRuntime, removedPersistent] = await Promise.all([
    removeRunDropIns(runtimeControl, run),
    removeRunDropIns(persistentControl, run),
  ]);
  if (removedRuntime + removedPersistent > 0) {
    await Bun.spawn(["systemctl", "--user", "daemon-reload"]).exited;
  }
}

export { stopRunSlices };
