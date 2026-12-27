import { managed } from "@seatd/client/seatd-client";
import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { createCleanups } from "./_cleanups.ts";
import { unwrap } from "./_harness.ts";
import { until } from "./_holder-activity-rig.ts";
import { launchKey, ready, settle } from "./_managed-pipe.ts";
import {
  after,
  boot,
  home,
  killed,
  launchOf,
  once,
  onceSaved,
  PAST_FIRST_WAIT_MS,
  pidIn,
  rewrite,
  SEAT,
  saved,
  terminalPid,
} from "./_managed-restore.ts";

/* What seatd makes of an end that is not what it looks like, and of a daemon that died at a bad moment. */

const cleanups = createCleanups();
afterEach(cleanups.runAll);
const TEST_MS = 60_000;
const PRIVATE_FILE = 0o600;

test(
  "a program that ends well because its launcher was told to stop has not finished",
  async () => {
    const place = await home(cleanups);
    const { host } = await boot(cleanups, place);
    const up = `${place.home}/up`;
    const polite = `trap 'exit 0' TERM; echo > ${up}; while :; do sleep 0.1; done`;
    unwrap(await managed(host, launchOf(place, ["/bin/sh", "-c", polite])));
    const first = await ready(host);
    await until(async () => {
      if (await Bun.file(up).exists()) {
        return true;
      }
    }, "the program's trap");
    process.kill(await pidIn(first, "launcher.pid"), "SIGTERM");
    const second = await after(host, first);
    const program = await Bun.file(`${first.directory}/program.json`).json();
    expect(program.exit).toMatchObject({ isStopped: true });
    expect(second.restore?.starts).toBe(2);
    await settle(host, second.episode);
  },
  TEST_MS,
);

test(
  "a session in a terminal comes back when its program is killed or its launcher stopped, until that exits with 0",
  async () => {
    const place = await home(cleanups);
    const { host } = await boot(cleanups, place);
    const go = `${place.home}/go`;
    const asked = launchOf(place, ["/bin/sh", "-c", `while [ ! -e ${go} ]; do sleep 0.1; done`]);
    unwrap(await managed(host, { ...asked, template: { ...asked.template, adapter: "terminal" } }));
    const first = await ready(host);
    const program = await terminalPid(host);
    process.kill(program, "SIGKILL");
    const second = await after(host, first);
    const next = await terminalPid(host, program);
    process.kill(await pidIn(second, "launcher.pid"), "SIGTERM");
    const third = await after(host, second);
    await terminalPid(host, next);
    await Bun.write(go, "");
    const over = await once(host, (row) => row.restore?.state === "ended");
    expect(over).toMatchObject({ source: third.source, restore: { reason: "its program finished" } });
    await settle(host, third.episode);
  },
  TEST_MS,
);

test(
  "a program that finished in a terminal has finished, renamed or not, however long what it left there takes to end",
  async () => {
    const place = await home(cleanups);
    const { host } = await boot(cleanups, place);
    const go = `${place.home}/go`;
    const leaving = `(trap '' TERM HUP; exec sleep 600) & while [ ! -e ${go} ]; do sleep 0.1; done`;
    const asked = launchOf(place, ["/bin/sh", "-c", leaving]);
    unwrap(await managed(host, { ...asked, template: { ...asked.template, adapter: "terminal" } }));
    const { source, episode } = await ready(host);
    // At once: the launch may be ready before its terminal is there.
    unwrap(await managed(host, { op: "progress", launchKey, episode }));
    await terminalPid(host);
    unwrap(await host.seatRename(`${SEAT}-tty`, "renamed"));
    await Bun.write(go, "");
    const over = await once(host, (row) => row.source !== source || row.restore?.state === "ended");
    expect(over).toMatchObject({ source, restore: { reason: "its program finished" } });
    await settle(host, episode);
  },
  TEST_MS,
);

test(
  "stopping the seat of a session that waits, or its terminal, ends it, and late progress is refused",
  async () => {
    const place = await home(cleanups);
    const daemon = await boot(cleanups, place);
    unwrap(await managed(daemon.host, launchOf(place)));
    const first = await ready(daemon.host);
    await daemon.kill();
    await killed(first);
    // It waits for good: a live process under the launcher's pid may be the launcher for all that is known.
    rewrite(place, ({ start: _start, ...record }) => ({
      ...record,
      pid: process.pid,
      receipt: { ...record.receipt, status: "exited" },
    }));
    const { host } = await boot(cleanups, place);
    await once(host, (row) => row.restore?.state === "waiting");
    expect((await managed(host, { op: "progress", launchKey, episode: first.episode })).ok).toBe(false);
    // Nothing runs in the seat, so the answer may be that there was nothing to stop.
    await host.kill(SEAT);
    expect(saved(place).receipt).toMatchObject({
      source: first.source,
      restore: { state: "ended", starts: 1, reason: "its seat was stopped" },
    });
    await settle(host, first.episode);

    const key = "terminal";
    const asked = { ...launchOf(place, ["/bin/sleep", "600"]), launchKey: key };
    unwrap(await managed(host, { ...asked, template: { ...asked.template, adapter: "terminal" } }));
    const { source, episode } = await ready(host, key);
    await terminalPid(host);
    unwrap(await host.kill(`${SEAT}-tty`));
    await Bun.sleep(PAST_FIRST_WAIT_MS);
    expect(unwrap(await managed(host, { op: "inspect", launchKey: key }))).toMatchObject({
      source,
      restore: { state: "ended", reason: "its seat was stopped" },
    });
    await settle(host, episode, key);
  },
  TEST_MS,
);

test(
  "a session whose daemon died while starting it is started again without anybody asking",
  async () => {
    const place = await home(cleanups);
    const daemon = await boot(cleanups, place);
    unwrap(await managed(daemon.host, launchOf(place)));
    const first = await ready(daemon.host);
    await daemon.kill();
    await killed(first);
    expect(await Bun.spawn(["rm", "-r", "--", first.directory]).exited).toBe(0);
    rewrite(place, ({ start: _start, pid: _pid, run, receipt, ...record }) => {
      const { episode: _episode, origin: _origin, generation: _generation, child: _child, ...rest } = receipt;
      return { ...record, run: { ...run, at: Date.now() }, receipt: { ...rest, status: "reserved" } };
    });
    const { host } = await boot(cleanups, place);
    // Nobody inspects it: seatd has to look by itself, once the launcher has had its time to begin.
    await onceSaved(place, ({ source, receipt }) => source !== first.source && receipt.episode !== undefined);
    const second = await ready(host);
    expect(second.restore?.starts).toBe(2);
    await settle(host, second.episode);
  },
  TEST_MS,
);

test(
  "a program its launcher did not live to name is started again only where its scope proves that it ended",
  async () => {
    const place = await home(cleanups);
    const daemon = await boot(cleanups, place);
    unwrap(await managed(daemon.host, launchOf(place)));
    const first = await ready(daemon.host);
    await daemon.kill();
    await killed(first);
    await Bun.write(`${first.directory}/program.json`, '{"isBridge":false}', { mode: PRIVATE_FILE });
    const { containment } = saved(place).run ?? {};
    const { host } = await boot(cleanups, place);
    const why = "it is not known which process its program was";
    const row = await once(host, ({ source, restore }) => source !== first.source || restore?.reason === why);
    expect(row.source === first.source).toBe(containment === "session");
    await settle(host, first.episode);
  },
  TEST_MS,
);
