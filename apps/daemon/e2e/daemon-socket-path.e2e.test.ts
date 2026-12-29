import { managed } from "@seatd/client/seatd-client";
import { ofThisPlatform } from "@seatd/host/_platform-tests";
import { expect, test } from "@seatd/host/_seated-tests";
import { socketPathBytesOf } from "@seatd/host/host-platform";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { PIPE_ENTRY } from "./_cli.ts";
import { launchKey } from "./_managed-pipe.ts";
import { bootPlainDaemon, type PlainDaemon, refusedStart, removePlace } from "./_plain-daemon.ts";

/*
 * A daemon on a root too long for its own socket (.dev/plans/macos-support, milestone 05): the lease refuses the path
 * before anything is held or bound, and the daemon ends at start with one error line naming the path and the host's
 * limit. Today's Bun would bind such a path through its folder, which only another Bun could reach.
 */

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
/** What lets a daemon start a managed launch here: the pipe launcher from source, and no caps to hold. */
const MANAGED_SETTINGS: Readonly<Record<string, string>> = {
  [SEATD_VARIABLE.managedLauncher.current]: PIPE_ENTRY,
  [SEATD_VARIABLE.allowUncapped.current]: "1",
};
/** The longest name any seat may have. */
const NAME_MAX_BYTES = 64;
/** How many characters of a UUID tell two runs' folders apart. */
const UNIQUE_LENGTH = 8;

test(
  "a root too long for the daemon's socket stops it at start with one line naming the path and the limit",
  async () => {
    const dir = `/tmp/seatd-socket-path-${crypto.randomUUID()}`;
    const root = `${dir}/${"r".repeat(LONG_ROOT_BYTES)}`;
    const place = { dir, home: `${dir}/home`, root, isRootNamed: true };
    try {
      const { exit, errors } = await refusedStart(place);
      expect(exit).toBe(1);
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
      await removePlace(place);
    }
  },
  EXIT_WAIT_MS,
);

/** Boots a daemon on a root that leaves an inbox socket `longest` bytes of name, and gives what `body` makes of it. */
async function underRootLeaving(
  longest: number,
  body: (daemon: PlainDaemon, home: string) => Promise<void>,
): Promise<void> {
  const dir = `/tmp/seatd-inbox-path-${crypto.randomUUID().slice(0, UNIQUE_LENGTH)}`;
  const root = `${dir}/${"r".repeat(LIMIT_BYTES - INBOX_PATH_BYTES - longest - dir.length - 1)}`;
  const place = { dir, home: `${dir}/home`, root, isRootNamed: true };
  let daemon: PlainDaemon | undefined;
  try {
    await Bun.spawn(["mkdir", "-p", place.home]).exited;
    await Bun.spawn(["mkdir", "-m", "700", "-p", root]).exited;
    daemon = await bootPlainDaemon(place, MANAGED_SETTINGS);
    await body(daemon, place.home);
  } finally {
    await daemon?.close();
    await removePlace(place);
  }
}

test(
  "a spawn whose inbox socket would pass the limit under its root is refused, naming the longest name that fits",
  async () => {
    await underRootLeaving(LONGEST_NAME_BYTES, async (daemon, home) => {
      const refused = await daemon.host.spawn({ seat: "lab-12", provider: "/bin/sh", workDir: home });
      expect(refused).toMatchObject({ ok: false, error: { kind: "refused", error: "SPAWN_FAILED" } });
      expect(JSON.stringify(refused)).toContain(`the longest name that fits is ${LONGEST_NAME_BYTES} bytes`);
      // A name that fits still starts, and the daemon said at its start what the root leaves a name.
      const fits = await daemon.host.spawn({ seat: "lab-1", provider: "/bin/sh", workDir: home });
      expect(fits.ok).toBe(true);
      const said = (await daemon.logLines()).map((line) => line.message);
      expect(said).toContain(
        `the daemon root is ${ROOT_BYTES} bytes long, so a new seat's name may be ${LONGEST_NAME_BYTES} bytes at most, not ${NAME_MAX_BYTES}: a seat's inbox socket is <root>/inbox/<name>.sock and must fit this host's socket path limit; a root ${NAME_MAX_BYTES - LONGEST_NAME_BYTES} bytes shorter, of ${ROOT_BYTES - (NAME_MAX_BYTES - LONGEST_NAME_BYTES)} bytes or less, takes any name`,
      );
    });
  },
  EXIT_WAIT_MS,
);

test(
  "a root that starts the daemon and leaves no seat name a byte says so at start, and every spawn says why",
  async () => {
    await underRootLeaving(0, async (daemon, home) => {
      const said = (await daemon.logLines()).map((line) => line.message ?? "");
      expect(said.filter((line) => line.includes("too long for any seat"))).toEqual([
        `the daemon root is ${LIMIT_BYTES - INBOX_PATH_BYTES} bytes long, 1 byte too long for any seat: a seat's inbox socket is <root>/inbox/<name>.sock, and under this root no name fits this host's socket path limit, so every new seat is refused; a root ${NAME_MAX_BYTES} bytes shorter, of ${LIMIT_BYTES - INBOX_PATH_BYTES - NAME_MAX_BYTES} bytes or less, takes any name`,
      ]);
      const refused = await daemon.host.spawn({ seat: "a", provider: "/bin/sh", workDir: home });
      expect(refused).toMatchObject({ ok: false, error: { kind: "refused", error: "SPAWN_FAILED" } });
      expect(JSON.stringify(refused)).toContain(
        "the daemon's root is too long for any seat name: the inbox socket of a one-byte name would pass this host's socket path limit by 1 byte",
      );
      // A managed launch, which answered the bare word nameRefused, says the same reason behind the kind.
      const template = {
        id: "cat",
        workspace: "shared",
        cwd: home,
        argv: ["/bin/cat"],
        adapter: "raw",
      } as const;
      const launched = await managed(daemon.host, {
        op: "launch",
        launchKey,
        seat: "a",
        session: "a",
        template,
      });
      expect(launched).toMatchObject({
        ok: true,
        value: {
          status: "failed",
          reason: expect.stringContaining("nameRefused: the daemon's root is too long for any seat name"),
        },
      });
    });
  },
  EXIT_WAIT_MS,
);
