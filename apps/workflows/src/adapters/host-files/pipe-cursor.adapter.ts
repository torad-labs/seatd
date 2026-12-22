import { lstatSync } from "node:fs";

/*
 * Tells a running pipe how far a run has durably read it. The run's own database is what a restart reads from; this is
 * for whoever looks at the pipe, and for its retention, so a pipe that is gone or does not answer costs nothing.
 */

const ANSWER_MS = 1000;

function isOurs(path: string): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  return stat?.isSocket() === true && stat.uid === process.getuid?.();
}

async function acknowledge(
  directory: string,
  cursor: { readonly consumer: string; readonly seq: number },
): Promise<boolean> {
  const path = `${directory}/stream-v2.sock`;
  if (!isOurs(path)) {
    return false;
  }
  const answered = Promise.withResolvers<boolean>();
  const timer = setTimeout(() => answered.resolve(false), ANSWER_MS);
  let socket: Bun.Socket | undefined;
  try {
    socket = await Bun.connect({
      unix: path,
      socket: {
        data: (): void => answered.resolve(true),
        close: (): void => answered.resolve(false),
        error: (): void => answered.resolve(false),
      },
    });
    const line = new TextEncoder().encode(`${JSON.stringify({ mode: "ack", ...cursor })}\n`);
    if (socket.write(line) !== line.length) {
      return false;
    }
    return await answered.promise;
  } catch (error) {
    if (!(error instanceof Error)) {
      throw error;
    }
    return false;
  } finally {
    clearTimeout(timer);
    socket?.terminate();
  }
}

export { acknowledge };
