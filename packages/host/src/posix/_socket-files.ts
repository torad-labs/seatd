import { codeOf } from "../thrown-error.ts";

/*
 * What the lease's and the settle's tests leave at a socket path, and how they look at it: a socket a listener
 * answers on, one whose listener died, and the stat of the path.
 */

const CHILD_BIND_DEADLINE_MS = 5000;
const POLL_MS = 20;
/** How many characters of a UUID tell two tests' folders apart. */
const UNIQUE_LENGTH = 8;

function isMissingPath(error: unknown): boolean {
  if (typeof error === "object" && error !== null && "code" in error) {
    return error.code === "ENOENT" || error.code === "ENOTDIR";
  }
  return false;
}

/** A socket handler that takes connections and ignores everything they do. */
export const IDLE_SOCKET_HANDLER: Bun.SocketHandler<undefined> = {
  open: (): void => undefined,
  data: (): void => undefined,
  drain: (): void => undefined,
  close: (): void => undefined,
  error: (): void => undefined,
};

export async function isSocketAt(path: string): Promise<boolean> {
  try {
    return (await Bun.file(path).stat()).isSocket();
  } catch (error) {
    if (isMissingPath(error)) {
      return false;
    }
    throw error;
  }
}

export async function hasFileAt(path: string): Promise<boolean> {
  try {
    await Bun.file(path).stat();
    return true;
  } catch (error) {
    if (isMissingPath(error)) {
      return false;
    }
    throw error;
  }
}

/** A socket whose listener died without cleanup: a child binds the path and is killed, so the file stays. */
export async function leaveStaleSocket(path: string): Promise<void> {
  const script = `Bun.listen({ unix: ${JSON.stringify(path)}, socket: { open() {}, data() {}, drain() {}, close() {}, error() {} } }); await new Promise(() => {});`;
  const child = Bun.spawn([process.execPath, "-e", script], { stdout: "ignore", stderr: "ignore" });
  try {
    const deadline = Date.now() + CHILD_BIND_DEADLINE_MS;
    while (!(await isSocketAt(path))) {
      if (Date.now() >= deadline) {
        throw new Error(`the stale-socket child never bound ${path}`);
      }
      await Bun.sleep(POLL_MS);
    }
  } finally {
    child.kill("SIGKILL");
    await child.exited;
  }
}

/** Whether a process has the pid. One this user may not signal does. */
export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = codeOf(error);
    if (code === "ESRCH") {
      return false;
    }
    if (code === "EPERM") {
      return true;
    }
    throw error;
  }
}

/** Runs a command to its end, and throws when it fails. */
export async function run(argv: readonly string[]): Promise<void> {
  const exit = await Bun.spawn({ cmd: [...argv], stdout: "ignore", stderr: "ignore" }).exited;
  if (exit !== 0) {
    throw new Error(`${argv.join(" ")} exited ${exit}`);
  }
}

/** A folder of the test's own under /tmp, made on first use, and removed by `remove`. */
export function testFolder(kind: string): { path(name: string): Promise<string>; remove(): Promise<void> } {
  const folder = `/tmp/seatd-${kind}-${crypto.randomUUID().slice(0, UNIQUE_LENGTH)}`;
  let isMade = false;
  return {
    path: async (name: string): Promise<string> => {
      if (!isMade) {
        isMade = true;
        await Bun.write(`${folder}/.made`, "");
      }
      return `${folder}/${name}`;
    },
    remove: (): Promise<void> => run(["rm", "-rf", "--", folder]),
  };
}
