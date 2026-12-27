/** A stale socket after a crash is not a running coordinator. Never send credentials. */
export async function writerHandoff(path: string): Promise<string | undefined> {
  try {
    await Bun.file(path).stat();
    const socket = await Bun.connect({
      unix: path,
      socket: {
        data(peer: Bun.Socket): void {
          peer.terminate();
        },
      },
    });
    socket.terminate();
    return path;
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      (error.code === "ENOENT" || error.code === "ECONNREFUSED")
    ) {
      return;
    }
    // An uninspectable old writer is not safe to replace.
    return path;
  }
}
