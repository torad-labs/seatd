import { listInboxPending, sendInboxTurn } from "@seatd/client/inbox";
import { managed } from "@seatd/client/seatd-client";
import { ofThisPlatform } from "@seatd/host/_platform-tests";
import { expect, test } from "@seatd/host/_seated-tests";
import { socketPathBytesOf } from "@seatd/host/host-platform";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { absolute } from "#kernel/_seat-names.ts";
import { PIPE_ENTRY, SEATD_ENTRY } from "./_cli.ts";
import { launchKey } from "./_managed-pipe.ts";
import { type DesktopSession, desktopSession, END_TURN, transcriptRecords } from "./_pipe-desktop.ts";
import {
  bootPlainDaemon,
  type PlainDaemon,
  type PlainPlace,
  refusedStart,
  removePlace,
} from "./_plain-daemon.ts";

/*
 * Daemon and Turn Inbox socket path bounds across Linux (107 bytes) and macOS (103 bytes), including live upgrade
 * and rollback continuity while an open session remains attached to its pre-upgrade `<root>/inbox/<seat>.sock` path.
 */

const LONG_ROOT_BYTES = 100;
const EXIT_WAIT_MS = 45_000;
const INBOX_POLL_MS = 50;
const INBOX_WAIT_MS = 15_000;
const OWNER_ONLY_DIR_MODE = 0o700;
const OWNER_ONLY_SOCK_MODE = 0o600;
const MODE_MODULUS = 0o1000;
const INBOX_PATH_BYTES: number = "/inbox/".length + ".sock".length;
const UPGRADE_DIRECT_ROOM_BYTES = 12;
const NAME_MAX_BYTES = 64;
const UNIQUE_LENGTH = 8;
const OPEN_SEAT = "open-seat";
const PRE_UPGRADE_ENTRY = "e2e/_direct-inbox-daemon.ts";
const HOLDER_ENTRY = Bun.fileURLToPath(new URL("../../holder/src/main.ts", import.meta.url));
const SESSION_ID = "5e55a0f0-0000-4000-8000-000000000077";
const LIMIT_BYTES = ofThisPlatform({
  linux: socketPathBytesOf("linux"),
  darwin: socketPathBytesOf("darwin"),
});
const MANAGED_SETTINGS: Readonly<Record<string, string>> = {
  [SEATD_VARIABLE.managedLauncher.current]: PIPE_ENTRY,
  [SEATD_VARIABLE.allowUncapped.current]: "1",
};
const HELD_SETTINGS: Readonly<Record<string, string>> = {
  ...MANAGED_SETTINGS,
  [SEATD_VARIABLE.terminalHolder.current]: "on",
};

function testFlag(flag: "-L" | "-S" | "-e", path: string): boolean {
  return Bun.spawnSync(["test", flag, path]).exitCode === 0;
}

async function cliInboxPending(
  root: string,
  seat: string,
): Promise<{ readonly exit: number; readonly parsed: unknown }> {
  const cliArgs = [process.execPath, SEATD_ENTRY, "--root", root, "--json", "inbox", "pending", seat];
  const cliRun = Bun.spawn(cliArgs, { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [cliOut, exit] = await Promise.all([new Response(cliRun.stdout).text(), cliRun.exited]);
  return { exit, parsed: JSON.parse(cliOut) };
}

async function makeLongPlace(directRoomBytes: number): Promise<PlainPlace> {
  const dir = `/tmp/seatd-inbox-path-${crypto.randomUUID().slice(0, UNIQUE_LENGTH)}`;
  const padLength = LIMIT_BYTES - INBOX_PATH_BYTES - directRoomBytes - dir.length - 1;
  const root = `${dir}/${"r".repeat(padLength)}`;
  const place: PlainPlace = { dir, home: `${dir}/home`, root, isRootNamed: true };
  await Bun.spawn(["mkdir", "-m", "700", "-p", dir, place.home, root]).exited;
  await Bun.write(`${place.home}/claude`, "#!/bin/sh\nexec sleep 60\n");
  await Bun.spawn(["chmod", "755", `${place.home}/claude`]).exited;
  return place;
}

async function waitForSeatInbox(daemon: PlainDaemon, seat: string): Promise<string> {
  const deadline = Date.now() + INBOX_WAIT_MS;
  while (Date.now() < deadline) {
    const listed = await daemon.host.list();
    if (listed.ok) {
      const inbox = listed.value.seats.find((row) => row.seat === seat)?.inbox;
      if (inbox !== undefined) {
        return inbox;
      }
    }
    await Bun.sleep(INBOX_POLL_MS);
  }
  throw new Error(`timed out waiting for inbox socket of ${seat}`);
}

async function waitForTranscriptUserText(desktop: DesktopSession, expected: string): Promise<void> {
  const deadline = Date.now() + INBOX_WAIT_MS;
  while (Date.now() < deadline) {
    const records = await transcriptRecords(desktop.transcript);
    const hasMatch = records.some((record) => {
      if (record.type !== "user" || typeof record.message !== "object" || record.message === null) {
        return false;
      }
      return "content" in record.message && record.message.content === expected;
    });
    if (hasMatch) {
      return;
    }
    await Bun.sleep(INBOX_POLL_MS);
  }
  throw new Error(`timed out waiting for transcript message "${expected}"`);
}

async function deliverAndFinishTurn(
  desktop: DesktopSession,
  turn: { readonly socketPath: string; readonly id: string; readonly text: string },
): Promise<void> {
  const sent = await sendInboxTurn({
    socketPath: turn.socketPath,
    id: turn.id,
    text: turn.text,
    isWaiting: true,
  });
  expect(sent.ok).toBe(true);
  await waitForTranscriptUserText(desktop, turn.text);
  await desktop.write(END_TURN);
}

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
      expect(testFlag("-e", `${root}/seatd.sock`)).toBe(false);
    } finally {
      await removePlace(place);
    }
  },
  EXIT_WAIT_MS,
);

async function verifyShortInboxModes(paths: {
  readonly root: string;
  readonly shortFolder: string;
  readonly socketPath: string;
}): Promise<void> {
  const [inboxStat, dirStat, sockStat] = await Promise.all([
    Bun.file(`${paths.root}/inbox`).stat(),
    Bun.file(paths.shortFolder).stat(),
    Bun.file(paths.socketPath).stat(),
  ]);
  expect(inboxStat.mode % MODE_MODULUS).toBe(OWNER_ONLY_DIR_MODE);
  expect(dirStat.mode % MODE_MODULUS).toBe(OWNER_ONLY_DIR_MODE);
  expect(sockStat.mode % MODE_MODULUS).toBe(OWNER_ONLY_SOCK_MODE);
}

test(
  "a root leaving zero bytes under <root>/inbox spawns a 64-byte seat via a sealed short inbox folder and cleans it up",
  async () => {
    const place = await makeLongPlace(0);
    let daemon: PlainDaemon | undefined;
    let externalShortFolder = "";
    try {
      daemon = await bootPlainDaemon(place, MANAGED_SETTINGS);
      const maxSeat = `s-${"x".repeat(NAME_MAX_BYTES - 2)}`;
      const claudeBin = `${place.home}/claude`;
      expect((await daemon.host.spawn({ seat: maxSeat, provider: claudeBin, workDir: place.home })).ok).toBe(
        true,
      );
      const overMax = await daemon.host.spawn({
        seat: `${maxSeat}z`,
        provider: claudeBin,
        workDir: place.home,
      });
      expect(overMax).toMatchObject({ ok: false, error: { kind: "refused", error: "SPAWN_FAILED" } });

      const advertised = await waitForSeatInbox(daemon, maxSeat);
      expect(new TextEncoder().encode(advertised).byteLength).toBeLessThanOrEqual(LIMIT_BYTES);
      expect(!testFlag("-L", `${place.root}/inbox`) && testFlag("-L", `${place.root}/inbox/.target`)).toBe(
        true,
      );
      expect(testFlag("-L", `${place.root}/inbox/${maxSeat}.sock`)).toBe(true);

      externalShortFolder = advertised.slice(0, advertised.lastIndexOf("/"));
      await verifyShortInboxModes({
        root: place.root,
        shortFolder: externalShortFolder,
        socketPath: advertised,
      });
      expect(await listInboxPending(advertised)).toEqual({ ok: true, value: { count: 0, answers: [] } });

      const cli = await cliInboxPending(place.root, maxSeat);
      expect(cli.exit).toBe(0);
      expect(cli.parsed).toMatchObject({ ok: true, command: "inbox", result: { seat: maxSeat, count: 0 } });

      const managedSeat = `m-${"y".repeat(NAME_MAX_BYTES - 2)}`;
      const launched = await managed(daemon.host, {
        op: "launch",
        launchKey,
        seat: managedSeat,
        session: managedSeat,
        template: { id: "cat", workspace: "shared", cwd: place.home, argv: ["/bin/cat"], adapter: "raw" },
      });
      expect(launched.ok && launched.value.status).not.toBe("failed");

      await daemon.close();
      daemon = undefined;
      expect(testFlag("-e", externalShortFolder)).toBe(false);
      expect(testFlag("-L", `${place.root}/inbox/.target`)).toBe(false);
    } finally {
      await daemon?.close();
      await removePlace(place);
    }
  },
  EXIT_WAIT_MS,
);

function startOpenDesktop(place: PlainPlace): Promise<DesktopSession> {
  return desktopSession(
    {
      daemon: {
        home: {
          dir: place.dir,
          rootDir: absolute(place.root),
          providerBinDir: absolute(place.home),
          remove: (): Promise<void> => Promise.resolve(),
        },
      },
      workDir: place.home,
      transcriptHome: place.home,
      seat: OPEN_SEAT,
    },
    SESSION_ID,
  );
}

const FOREIGN_ENV =
  /^(?:SEATD_|TORAD_|NOTIFY_SOCKET$|WATCHDOG_|INVOCATION_ID$|XPC_SERVICE_NAME$|CODEX_HOME$|CLAUDE_CONFIG_DIR$)/u;

function startHolderOn(place: PlainPlace): ReturnType<typeof Bun.spawn> {
  const env = Object.fromEntries([
    ...Object.entries(Bun.env).filter(
      (pair): pair is [string, string] => pair[1] !== undefined && !FOREIGN_ENV.test(pair[0]),
    ),
    ["HOME", place.home],
    [SEATD_VARIABLE.root.current, place.root],
  ]);
  return Bun.spawn([process.execPath, HOLDER_ENTRY], {
    cwd: place.home,
    env,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
}

test(
  "an open pipe session keeps reaching its old <root>/inbox/<seat>.sock path across an upgrade and an abrupt rollback",
  async () => {
    const place = await makeLongPlace(UPGRADE_DIRECT_ROOM_BYTES);
    const oldSocketPath = `${place.root}/inbox/${OPEN_SEAT}.sock`;
    const holder = startHolderOn(place);
    let daemon: PlainDaemon | undefined;
    let desktop: DesktopSession | undefined;
    try {
      daemon = await bootPlainDaemon(place, HELD_SETTINGS, PRE_UPGRADE_ENTRY);
      desktop = await startOpenDesktop(place);
      expect(await waitForSeatInbox(daemon, OPEN_SEAT)).toBe(oldSocketPath);
      expect(testFlag("-S", oldSocketPath) && !testFlag("-L", oldSocketPath)).toBe(true);
      await deliverAndFinishTurn(desktop, { socketPath: oldSocketPath, id: "t1", text: "before upgrade" });

      await daemon.close();
      daemon = await bootPlainDaemon(place, HELD_SETTINGS);
      expect(await waitForSeatInbox(daemon, OPEN_SEAT)).not.toBe(oldSocketPath);
      expect(!testFlag("-L", `${place.root}/inbox`) && testFlag("-L", oldSocketPath)).toBe(true);
      await deliverAndFinishTurn(desktop, { socketPath: oldSocketPath, id: "t2", text: "during upgrade" });
      const maxSeat = `u-${"z".repeat(NAME_MAX_BYTES - 2)}`;
      expect(
        (await daemon.host.spawn({ seat: maxSeat, provider: `${place.home}/claude`, workDir: place.home }))
          .ok,
      ).toBe(true);
      await waitForSeatInbox(daemon, maxSeat);
      expect((await cliInboxPending(place.root, maxSeat)).exit).toBe(0);

      await daemon.kill();
      daemon = await bootPlainDaemon(place, HELD_SETTINGS, PRE_UPGRADE_ENTRY);
      expect(await waitForSeatInbox(daemon, OPEN_SEAT)).toBe(oldSocketPath);
      expect(testFlag("-S", oldSocketPath) && !testFlag("-L", oldSocketPath)).toBe(true);
      await deliverAndFinishTurn(desktop, { socketPath: oldSocketPath, id: "t3", text: "after rollback" });
      expect((await cliInboxPending(place.root, OPEN_SEAT)).exit).toBe(0);
    } finally {
      desktop?.process.kill("SIGKILL");
      await daemon?.close();
      holder.kill("SIGKILL");
      await removePlace(place);
    }
  },
  EXIT_WAIT_MS,
);
