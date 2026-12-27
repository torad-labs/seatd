/**
 * Stops only this run's units and removes only its files: its one outer slice, `app-seatd-<run>.slice`, which stops
 * every slice and scope inside it, and the runtime drop-ins `systemctl set-property --runtime` wrote for its slices.
 * It does nothing where there is no `systemctl`.
 */
async function stopRunSlices(run: string): Promise<void> {
  // A host without systemd (a Mac) started no slice, so there is nothing to stop and no drop-in written.
  if (Bun.which("systemctl") === null) {
    return;
  }
  await Bun.spawn(["systemctl", "--user", "stop", `app-seatd-${run}.slice`]).exited;
  const controlFolder = `${Bun.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid?.()}`}/systemd/user.control`;
  // A user manager that holds no runtime drop-in, as a freshly booted one, has no control folder at all.
  const dropIns = await Array.fromAsync(
    new Bun.Glob(`app-seatd-${run}*.slice.d`).scan({ cwd: controlFolder, onlyFiles: false }),
  ).catch((error: unknown) => {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return [];
    }
    throw error;
  });
  if (dropIns.length > 0) {
    await Bun.spawn(["rm", "-rf", "--", ...dropIns.map((name) => `${controlFolder}/${name}`)]).exited;
  }
}

export { stopRunSlices };
