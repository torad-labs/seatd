import { ofThisPlatform } from "@seatd/host/_platform-tests";
import { expect, test } from "@seatd/host/_seated-tests";
import { socketPathBytesOf } from "@seatd/host/host-platform";
import { bootPlainDaemon, type PlainDaemon, removePlace } from "./_plain-daemon.ts";

/*
 * A daemon on a root too long for its own socket (.dev/plans/macos-support, milestone 05): the lease refuses the path
 * before anything is held or bound, and the daemon ends at start with one error line naming the path and the host's
 * limit. Today's Bun would bind such a path through its folder, which only another Bun could reach.
 */

const ROOT = Bun.fileURLToPath(new URL("../../..", import.meta.url)).replace(/\/$/u, "");
/** What could point the daemon at another root, principal or service manager, left out of its environment. */
const FOREIGN = /^(?:SEATD_|TORAD_|NOTIFY_SOCKET$|WATCHDOG_|INVOCATION_ID$|CODEX_HOME$|CLAUDE_CONFIG_DIR$)/u;
/** A root folder name long enough that its seatd.sock passes any platform's 107 or 103 bytes. */
const LONG_ROOT_BYTES = 100;
const EXIT_WAIT_MS = 20_000;
/** What an inbox socket's path holds besides the root and the seat's name: `/inbox/` and `.sock`. */
const INBOX_PATH_BYTES: number = "/inbox/".length + ".sock".length;
/** The seat name length the root leaves room for, which the refusal names. */
const LONGEST_NAME_BYTES = 5;
/** The longest socket path this host binds: 107 bytes on Linux, 103 on macOS. */
const LIMIT_BYTES = ofThisPlatform({
  linux: socketPathBytesOf("linux"),
  darwin: socketPathBytesOf("darwin"),
});
/** A root whose seatd.sock fits the host's limit and leaves an inbox socket `LONGEST_NAME_BYTES` of name. */
const ROOT_BYTES: number = LIMIT_BYTES - INBOX_PATH_BYTES - LONGEST_NAME_BYTES;
/** How many characters of a UUID tell two runs' folders apart. */
const UNIQUE_LENGTH = 8;

interface LogLine {
  readonly level?: string;
  readonly message?: string;
  readonly detail?: string;
}

test(
  "a root too long for the daemon's socket stops it at start with one line naming the path and the limit",
  async () => {
    const dir = `/tmp/seatd-socket-path-${crypto.randomUUID()}`;
    const root = `${dir}/${"r".repeat(LONG_ROOT_BYTES)}`;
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
      expect(errors[0]?.detail).toContain(`${root}/seatd.sock`);
      expect(errors[0]?.detail).toContain("this host binds");
      // exists() answers false for a socket, so the stat is the look.
      let isBound = false;
      try {
        await Bun.file(`${root}/seatd.sock`).stat();
        isBound = true;
      } catch (error: unknown) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
          throw error;
        }
      }
      expect(isBound).toBe(false);
    } finally {
      await Bun.spawn(["rm", "-rf", "--", dir]).exited;
    }
  },
  EXIT_WAIT_MS,
);

test(
  "a spawn whose inbox socket would pass the limit under its root is refused, naming the longest name that fits",
  async () => {
    const dir = `/tmp/seatd-inbox-path-${crypto.randomUUID().slice(0, UNIQUE_LENGTH)}`;
    const root = `${dir}/${"r".repeat(ROOT_BYTES - dir.length - 1)}`;
    const place = { dir, home: `${dir}/home`, root, isRootNamed: true };
    let daemon: PlainDaemon | undefined;
    try {
      await Bun.spawn(["mkdir", "-p", place.home]).exited;
      await Bun.spawn(["mkdir", "-m", "700", "-p", root]).exited;
      daemon = await bootPlainDaemon(place);
      const refused = await daemon.host.spawn({ seat: "eli-12", provider: "/bin/sh", workDir: place.home });
      expect(refused).toMatchObject({ ok: false, error: { kind: "refused", error: "SPAWN_FAILED" } });
      expect(JSON.stringify(refused)).toContain(`the longest name that fits is ${LONGEST_NAME_BYTES} bytes`);
    } finally {
      await daemon?.close();
      await removePlace(place);
    }
  },
  EXIT_WAIT_MS,
);
