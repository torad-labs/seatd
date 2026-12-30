/** Bun macro: bundle `@seatd/gym` as a built-in module so `seatd build` and `seatd run` support `@seatd/gym` imports directly. */
export function embeddedGymSource(): string {
  const entrypoint = Bun.fileURLToPath(new URL("../../../../packages/gym/src/gym.ts", import.meta.url));
  const built = Bun.spawnSync({
    cmd: [
      process.execPath,
      "build",
      entrypoint,
      "--format=esm",
      "--target=browser",
      "--minify-whitespace",
      "--external",
      "@seatd/program/program",
      "--external",
      "@seatd/program/fragments",
      "--external",
      "@seatd/program/capabilities",
      "--external",
      "@seatd/program/cluster",
      "--external",
      "@seatd/program/expr",
      "--external",
      "@seatd/program/field-schema",
    ],
    stdout: "pipe",
    stderr: "pipe",
  });
  if (!built.success) {
    throw new Error(`Failed to bundle built-in @seatd/gym module: ${built.stderr.toString()}`);
  }
  return built.stdout.toString();
}
