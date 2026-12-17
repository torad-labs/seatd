import { expect, test } from "@seatd/host/_seated-tests";
import { encodeFrame, FrameDecoder } from "@seatd/protocol/frame-codec";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { makeFolders, removeFolder } from "./_scratch-folder.ts";

/*
 * A daemon whose root already has a socket that a live program which is not seatd answers on, as a daemon that is not
 * seatd holds a root it shares (#157): the daemon ends at start with one error line that names the socket and says
 * what answers there is not seatd, exits non-zero, and leaves that program, its socket and the root's files alone.
 */

const ROOT = Bun.fileURLToPath(new URL("../../..", import.meta.url)).replace(/\/$/u, "");
/** What could point the daemon at another root, principal or service manager, left out of its environment. */
const FOREIGN = /^(?:SEATD_|TORAD_|NOTIFY_SOCKET$|WATCHDOG_|INVOCATION_ID$|CODEX_HOME$|CLAUDE_CONFIG_DIR$)/u;
const EXIT_WAIT_MS = 20_000;
/** How many characters of a UUID tell two runs' folders apart, keeping the socket path short. */
const UNIQUE_LENGTH = 8;

interface LogLine {
  readonly level?: string;
  readonly reason?: string;
  readonly detail?: string;
}

/** A hello as a daemon that is not seatd answers a token: authenticated, with no protocolVersion. */
const OTHER_HELLO: JsonValue = { ok: true, result: { authenticated: true, capabilities: [] } };

/** A program that is not seatd, listening on `socketPath`: it answers every token frame with its own hello. */
function startOtherDaemon(socketPath: string): { greeted(): number; stop(): void } {
  const decoder = new FrameDecoder();
  let greetings = 0;
  const server = Bun.listen({
    unix: socketPath,
    socket: {
      binaryType: "uint8array",
      data(socket: Bun.Socket<undefined>, chunk: Uint8Array): void {
        for (const frame of decoder.push(chunk).frames) {
          const encoded = encodeFrame(OTHER_HELLO);
          if (frame.kind === "payload" && encoded.ok) {
            greetings += 1;
            socket.write(encoded.value);
          }
        }
      },
    },
  });
  return { greeted: () => greetings, stop: () => server.stop(true) };
}

/** Sends one token frame to `socketPath` and waits for any reply: whether what listens there still answers. */
async function answersAt(socketPath: string): Promise<boolean> {
  const { promise, resolve } = Promise.withResolvers<boolean>();
  const token = encodeFrame({ token: "probe" });
  if (!token.ok) {
    throw new Error("the probe's token frame did not encode");
  }
  const socket = await Bun.connect({
    unix: socketPath,
    socket: { data: (): void => resolve(true), close: (): void => resolve(false) },
  });
  socket.write(token.value);
  const isAnswered = await promise;
  socket.end();
  return isAnswered;
}

/** Whether anything is at `path`; a stat, since exists() answers false for a socket. */
async function isPresent(path: string): Promise<boolean> {
  try {
    await Bun.file(path).stat();
    return true;
  } catch (error: unknown) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

test(
  "a root whose socket a program that is not seatd answers on stops the daemon at start, naming why, and touches nothing",
  async () => {
    const dir = `/tmp/sd-foreign-${crypto.randomUUID().slice(0, UNIQUE_LENGTH)}`;
    const root = `${dir}/root`;
    const socketPath = `${root}/seatd.sock`;
    await makeFolders([`${dir}/home`]);
    await makeFolders([root], "700");
    const other = startOtherDaemon(socketPath);
    try {
      const env = Object.fromEntries([
        ...Object.entries(Bun.env).filter(
          (entry): entry is [string, string] => entry[1] !== undefined && !FOREIGN.test(entry[0]),
        ),
        ["HOME", `${dir}/home`],
        ["SEATD_ROOT", root],
        ["SEATD_TERMINAL_HOLDER", "off"],
      ]);
      const daemon = Bun.spawn([process.execPath, `${ROOT}/apps/feature-daemon/src/main.ts`], {
        cwd: ROOT,
        env,
        stdin: "ignore",
        stdout: "ignore",
        stderr: "pipe",
      });
      const [stderr, exit] = await Promise.all([new Response(daemon.stderr).text(), daemon.exited]);

      expect(exit).toBe(1);
      const errors = stderr
        .split("\n")
        .filter((line) => line.startsWith("{"))
        .map((line): LogLine => JSON.parse(line))
        .filter((line) => line.level === "error");
      expect(errors).toHaveLength(1);
      expect(errors[0]?.reason).toBe("livePeer");
      expect(errors[0]?.detail).toContain(socketPath);
      expect(errors[0]?.detail).toContain("is not seatd");
      // The program that holds the socket still answers on it, and the daemon wrote nothing into the root.
      expect(await answersAt(socketPath)).toBe(true);
      expect(other.greeted()).toBeGreaterThan(0);
      const written = await Promise.all(
        ["host.token", "seatd.db"].map((name) => isPresent(`${root}/${name}`)),
      );
      expect(written).toEqual([false, false]);
    } finally {
      other.stop();
      await removeFolder(dir);
    }
  },
  EXIT_WAIT_MS,
);
