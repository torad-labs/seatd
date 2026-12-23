import { ofThisPlatform } from "@seatd/host/_platform-tests";
import { afterEach, describe, expect, test } from "@seatd/host/_seated-tests";
import { createTestRoot } from "#composition/test-root.ts";
import { createCleanups } from "./_cleanups.ts";
import {
  type BootedDaemon,
  bootDaemon,
  connectRaw,
  drive,
  makeHome,
  type RawConnection,
  refusalOf,
  unwrap,
} from "./_harness.ts";

/**
 * The daemon's error codes and its own life over a real socket with sim seats (14-build-order.md,
 * phase 6): the refusals, the lease, recovery after a crash, and the screen library that will not open.
 */

/** How many times the host token's connection is tried while the daemon sees the first one close. */
const HOST_TOKEN_FREE_ATTEMPTS = 500;
const CLOCK_SLICE_MS = 5;
/** How the host's loader says a library is not there: glibc's words on Linux, dyld's on macOS. */
const MISSING_LIBRARY = ofThisPlatform({ linux: "No such file or directory", darwin: "(no such file)" });

const cleanups = createCleanups();

afterEach(cleanups.runAll);

async function connectRawWhenFree(daemon: BootedDaemon): Promise<RawConnection> {
  let lastConnectError: unknown;
  for (let attempt = 0; attempt < HOST_TOKEN_FREE_ATTEMPTS; attempt += 1) {
    daemon.root.clock.advance(CLOCK_SLICE_MS);
    try {
      return await connectRaw(daemon.root.config.socketPath, daemon.hostToken);
    } catch (error: unknown) {
      lastConnectError = error;
      await Bun.sleep(1);
    }
  }
  throw new Error("the host token never freed for the raw connection", { cause: lastConnectError });
}

describe("error codes", () => {
  test("after seat and frame errors the host reconnects and still sees the peer spawned by a seat token", async () => {
    const daemon = await cleanups.startDaemon();
    expect(refusalOf(await daemon.host.write({ seat: "ghost", bytes: "boo" })).error).toBe("UNKNOWN_SEAT");
    expect(refusalOf(await daemon.host.readScreen("ghost")).error).toBe("UNKNOWN_SEAT");
    const submitted = await drive(daemon.root, daemon.host.submit({ seat: "ghost", text: "hello" }));
    expect(refusalOf(submitted).error).toBe("UNKNOWN_SEAT");
    // A kill of a seat that is not there is an answer, not a refusal.
    expect(unwrap(await daemon.host.kill("ghost")).isKilled).toBe(false);
    expect(refusalOf(await daemon.host.spawn({ seat: "bad", provider: "emacs" })).error).toBe("SPAWN_FAILED");

    const spawned = unwrap(await daemon.host.spawn({ seat: "insider", provider: "claude" }));
    const seatClient = await daemon.connect(spawned.token);
    // A seat's token may call what the host's may, on any seat (November 11, 2026): it starts another seat,
    // and what it asks wrongly gets the host's answer, not a refusal of the seat.
    expect(unwrap(await seatClient.spawn({ seat: "other", provider: "claude" })).seat).toBe("other");
    expect(refusalOf(await seatClient.readScreen("ghost")).error).toBe("UNKNOWN_SEAT");
    seatClient.close();

    // The host token holds one active connection: the library client lets go before the raw
    // connection takes its place, and the token frees when the daemon sees the socket close.
    daemon.host.close();
    const raw = await connectRawWhenFree(daemon);

    raw.sendPayload('{"verb":123}');
    const malformed = await raw.next();
    expect(malformed.error).toBe("MALFORMED");

    // The legacy's snapshot, restore and reward-write never had a handler and left the table, so
    // each is a verb the daemon does not know (17-evaluation-layer.md section 5).
    for (const verb of ["snapshot", "restore", "reward-write"]) {
      raw.send({ verb, args: { seat: "alpha" } });
      expect(await raw.next()).toEqual({
        ok: false,
        error: "MALFORMED",
        reason: `${verb} is not a registered verb`,
      });
    }

    // A verb the table never named is a malformed frame, as the legacy's guard answers it
    // (`server/FrameGuard.kt:131-135`, and Dispatch's "no handler for verb" else branch).
    raw.send({ verb: "frob" });
    const unregistered = await raw.next();
    expect(unregistered.error).toBe("MALFORMED");
    raw.send({ verb: "alive", args: { seat: "other" } });
    expect(await raw.next()).toEqual({ ok: true, result: { alive: true } });
    raw.close();
  });
});

describe("daemon life: refusing", () => {
  test("only the lease holder can serve: a rival fails and the incumbent accepts work until quiesce", async () => {
    const daemon = await cleanups.startDaemon();
    const rival = await createTestRoot({
      rootDir: daemon.home.rootDir,
      providerBinDir: daemon.home.providerBinDir,
    });
    cleanups.add(async () => {
      await rival[Symbol.asyncDispose]();
    });
    expect(await drive(rival, rival.run())).toBe(1);
    expect(unwrap(await daemon.host.list()).seats).toHaveLength(0);
    unwrap(await daemon.host.spawn({ seat: "early", provider: "claude" }));
    const quiesced = unwrap(await drive(daemon.root, daemon.host.quiesce()));
    expect(quiesced.isQuiesced).toBe(true);
    expect(refusalOf(await daemon.host.spawn({ seat: "late", provider: "claude" })).error).toBe(
      "BACKEND_DENIED",
    );
  });
});

describe("daemon life: recovering", () => {
  test("after a crash, the next daemon over the same file frees the crashed run's label and serves again", async () => {
    const home = await makeHome();
    cleanups.add(home.remove);
    const first = await bootDaemon(home, { storage: "sqlite-file" });
    unwrap(await first.host.spawn({ seat: "survivor", provider: "claude", episodeLabel: "ep-crash" }));

    first.host.close();
    first.root.signals.fail(new Error("e2e crash"));
    expect(await drive(first.root, first.exited)).toBe(1);
    await first.root[Symbol.asyncDispose]();

    const second = await bootDaemon(home, { storage: "sqlite-file" });
    cleanups.add(async () => {
      await second.stop();
    });
    // Nothing is adopted: the crashed run's seat is not live under the new daemon.
    expect(unwrap(await second.host.list()).seats).toHaveLength(0);
    // The crashed run's episode was stamped at start, so its label is free for a new episode, and the
    // new seat serves its own token.
    const fresh = unwrap(
      await second.host.spawn({ seat: "fresh", provider: "claude", episodeLabel: "ep-crash" }),
    );
    const freshSeat = await second.connect(fresh.token);
    expect(unwrap(await freshSeat.whoami()).seat).toBe("fresh");
    freshSeat.close();
  });
});

describe("daemon life: the screen library", () => {
  test("a daemon whose screen library will not open refuses to start, says where it looked and why, and binds nothing", async () => {
    const home = await makeHome();
    cleanups.add(home.remove);
    const missing = `${home.dir}/lib/libseatd_screen.so`;

    const failure = await createTestRoot({
      rootDir: home.rootDir,
      providerBinDir: home.providerBinDir,
      screenEngineLibrary: missing,
      // On disk, so the database's absence below shows the library was looked for before it opened.
      storage: "sqlite-file",
    }).then(
      async (built) => {
        await built[Symbol.asyncDispose]();
        return "built";
      },
      (caught: unknown) => caught,
    );

    expect(failure).toBeInstanceOf(Error);
    if (!(failure instanceof Error)) {
      throw new Error("the failure is not an Error");
    }
    const reason = failure.message;
    expect(reason).toContain(`the screen engine library at ${missing} could not be loaded`);
    expect(reason).toContain(MISSING_LIBRARY);
    expect(reason).toContain("The only place looked: the configured path");
    // Nothing a client could reach was made: no socket, no token, no database.
    const names = ["seatd.sock", "host.token", "seatd.db"];
    const present = await Promise.all(names.map((name) => Bun.file(`${home.rootDir}/${name}`).exists()));
    expect(present).toEqual(names.map(() => false));
  });
});
