import { managed } from "@seatd/client/seatd-client";
import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { createCleanups } from "./_cleanups.ts";
import { unwrap } from "./_harness.ts";
import { applied, launchKey, ready, settle } from "./_managed-pipe.ts";
import {
  after,
  boot,
  home,
  inspect,
  killed,
  LIMIT,
  launchOf,
  once,
  pidIn,
  rewrite,
  SEAT,
  terminalPid,
} from "./_managed-restore.ts";
import { isRunning } from "./_real-holder.ts";

/* What brings a managed session back (docs/managed-pipes.md), and that no episode of it starts beside another. */

const cleanups = createCleanups();
afterEach(cleanups.runAll);
const TEST_MS = 60_000;

test(
  "a session whose program or launcher is killed comes back alone, and its earlier input stays readable",
  async () => {
    const place = await home(cleanups);
    const { host } = await boot(cleanups, place);
    // It goes on without its input, so that only seatd ends it once its launcher is gone. No program of the system's:
    // macOS hides the environment of those, and seatd takes them for the session's more readily.
    const staying = "process.stdin.resume(); setInterval(() => undefined, 1000)";
    unwrap(await managed(host, launchOf(place, [process.execPath, "-e", staying])));
    const first = await ready(host);
    expect(first.restore).toEqual({ state: "armed", starts: 1, limit: LIMIT });
    const sent = unwrap(await host.sendMessage({ seat: SEAT, text: "remember", idempotencyKey: "brief" }));
    expect(await applied(host)).toBe("applied");

    process.kill(await pidIn(first, "program.json"), "SIGKILL");
    const second = await after(host, first);
    const { source, directory, episode, origin, generation, child, ...same } = first;
    expect(second).toMatchObject({ ...same, restore: { state: "armed", starts: 2, limit: LIMIT } });
    expect(second.directory).not.toBe(directory);
    expect(second.episode).not.toBe(episode);
    expect(await applied(host)).toBe("applied");
    expect(unwrap(await host.deliveryStatus(sent.messageId)).state).toBe("confirmed");
    expect(unwrap(await managed(host, { op: "lineage", episode }))).toMatchObject({ launchKey, source });
    // The caller may not have heard what became of it. Asking again does not send it to the next episode.
    const again = unwrap(await host.sendMessage({ seat: SEAT, text: "remember", idempotencyKey: "brief" }));
    expect(again).toMatchObject({ messageId: sent.messageId, state: "confirmed" });

    // Progress of the lost episode is not this one's.
    expect((await managed(host, { op: "progress", launchKey, episode })).ok).toBe(false);
    const reported = unwrap(await managed(host, { op: "progress", launchKey, episode: second.episode }));
    expect(reported.restore?.starts).toBe(0);

    const orphan = await pidIn(second, "program.json");
    process.kill(await pidIn(second, "launcher.pid"), "SIGKILL");
    const third = await after(host, second);
    expect(await isRunning(orphan)).toBe(false);
    expect(third.restore?.starts).toBe(1);
    await settle(host, third.episode);
    expect((await inspect(host)).restore?.state).toBe("ended");
  },
  TEST_MS,
);

test(
  "a session is back after another boot of the host, whoever has its launcher's pid by then",
  async () => {
    const place = await home(cleanups);
    const daemon = await boot(cleanups, place);
    unwrap(await managed(daemon.host, launchOf(place, ["/bin/sleep", "600"])));
    const first = await ready(daemon.host);
    await daemon.kill();
    await killed(first);
    rewrite(place, ({ start: _start, run, ...record }) => ({
      ...record,
      pid: process.pid,
      run: { at: 0, ...run, bootId: "another-boot" },
    }));
    const { host } = await boot(cleanups, place);
    const second = await after(host, first);
    expect(second.cwd).toBe(first.cwd);
    expect(second.restore?.starts).toBe(2);
    await settle(host, second.episode);
  },
  TEST_MS,
);

test(
  "no episode is started while the one before it may still run, and retiring ends the wait",
  async () => {
    const place = await home(cleanups);
    const daemon = await boot(cleanups, place);
    unwrap(await managed(daemon.host, launchOf(place, ["/bin/sleep", "600"])));
    const first = await ready(daemon.host);
    await daemon.kill();
    await killed(first);
    // The same boot, and a live process under the launcher's pid that may be the launcher for all that is known.
    rewrite(place, ({ start: _start, ...record }) => ({
      ...record,
      pid: process.pid,
      receipt: { ...record.receipt, status: "exited" },
    }));
    const { host } = await boot(cleanups, place);
    const held = await once(host, (row) => row.restore?.reason === "its launcher may still be running");
    expect(held).toMatchObject({ source: first.source, restore: { state: "waiting", starts: 1 } });
    unwrap(await managed(host, { op: "retire", launchKey, episode: first.episode }));
    expect(await inspect(host)).toMatchObject({ source: first.source, restore: { state: "ended" } });
  },
  TEST_MS,
);

test(
  "a session in a terminal comes back with a terminal of its own",
  async () => {
    const place = await home(cleanups);
    const { host } = await boot(cleanups, place);
    const asked = launchOf(place, ["/bin/sleep", "600"]);
    unwrap(await managed(host, { ...asked, template: { ...asked.template, adapter: "terminal" } }));
    const first = await ready(host);
    const before = await terminalPid(host);
    process.kill(await pidIn(first, "launcher.pid"), "SIGKILL");
    const second = await after(host, first);
    await terminalPid(host, before);
    expect(await isRunning(before)).toBe(false);
    await settle(host, second.episode);
  },
  TEST_MS,
);
