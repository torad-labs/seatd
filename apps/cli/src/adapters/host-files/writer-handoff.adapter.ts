import { codeOf } from "@seatd/protocol/thrown-error";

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
    const code = codeOf(error);
    if (code === "ENOENT" || code === "ECONNREFUSED") {
      return;
    }
    // An uninspectable old writer is not safe to replace.
    return path;
  }
}
