import { managed } from "@seatd/client/seatd-client";
import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { createCleanups } from "./_cleanups.ts";
import { unwrap } from "./_harness.ts";
import { launchKey, ready, settle } from "./_managed-pipe.ts";
import {
  after,
  boot,
  gone,
  home,
  inspect,
  isThere,
  LIMIT,
  launchOf,
  once,
  PAST_FIRST_WAIT_MS,
  pidIn,
  SEAT,
} from "./_managed-restore.ts";

/* What ends a managed session that comes back for good (docs/managed-pipes.md). */

const cleanups = createCleanups();
afterEach(cleanups.runAll);
const TEST_MS = 60_000;
const FAILED = 3;

test(
  "a retired session never comes back, also by an earlier episode, twice, or while it waits",
  async () => {
    const place = await home(cleanups);
    const { host } = await boot(cleanups, place);
    const asked = launchOf(place);
    unwrap(await managed(host, asked));
    const first = await ready(host);
    expect((await managed(host, { op: "retire", launchKey, episode: "seat_999999" })).ok).toBe(false);
    process.kill(await pidIn(first, "program.json"), "SIGKILL");
    const second = await after(host, first);
    // The caller has not heard of the second one.
    await settle(host, first.episode);
    await settle(host, first.episode);
    expect(isThere(await pidIn(second, "launcher.pid"))).toBe(false);
    expect(await inspect(host)).toMatchObject({ source: second.source, status: "settled" });

    const key = "waits";
    unwrap(await managed(host, { ...asked, launchKey: key }));
    const third = await ready(host, key);
    process.kill(await pidIn(third, "program.json"), "SIGKILL");
    await gone(await pidIn(third, "launcher.pid"));
    await settle(host, third.episode, key);
    await Bun.sleep(PAST_FIRST_WAIT_MS);
    expect(unwrap(await managed(host, { op: "inspect", launchKey: key }))).toMatchObject({
      source: third.source,
      status: "settled",
      restore: { state: "ended", reason: "it was retired" },
    });
  },
  TEST_MS,
);

test(
  "a session that finished, or whose seat was stopped, does not come back",
  async () => {
    const place = await home(cleanups);
    const { host } = await boot(cleanups, place);
    const finishing = launchOf(place, ["/bin/sh", "-c", "read line"]);
    unwrap(await managed(host, finishing));
    await ready(host);
    unwrap(await host.sendMessage({ seat: SEAT, text: "done\n", idempotencyKey: "brief" }));
    const over = await once(host, (row) => row.restore?.state === "ended");
    expect(over).toMatchObject({ status: "exited", restore: { reason: "its program finished" } });
    await settle(host, over.episode ?? "");

    const key = "stopped";
    unwrap(await managed(host, { ...launchOf(place), launchKey: key }));
    const { source } = await ready(host, key);
    unwrap(await host.kill(SEAT));
    await Bun.sleep(PAST_FIRST_WAIT_MS);
    expect(unwrap(await managed(host, { op: "inspect", launchKey: key }))).toMatchObject({
      source,
      restore: { state: "ended", reason: "its seat was stopped" },
    });
  },
  TEST_MS,
);

test(
  "a session that keeps failing is started three times and then says why it stopped",
  async () => {
    const place = await home(cleanups);
    const { host } = await boot(cleanups, place);
    const log = `${place.home}/starts`;
    const asked = launchOf(place, ["/bin/sh", "-c", `echo start >> ${log}; sleep 0.3; exit ${FAILED}`]);
    unwrap(await managed(host, asked));
    const over = await once(host, (row) => row.restore?.state === "ended");
    expect(over.restore).toMatchObject({ starts: LIMIT, limit: LIMIT });
    expect(over.restore?.reason).toContain(`its program exited with ${FAILED}`);
    expect((await Bun.file(log).text()).trim().split("\n")).toHaveLength(LIMIT);
    expect(unwrap(await managed(host, asked)).source).toBe(over.source ?? "");
    const { restore: _restore, ...plain } = asked;
    expect(await managed(host, plain)).toMatchObject({
      ok: false,
      error: { reason: "launch key conflict" },
    });
  },
  TEST_MS,
);

test(
  "a session that comes back takes no fleet assignment",
  async () => {
    const place = await home(cleanups);
    const { host } = await boot(cleanups, place);
    unwrap(await managed(host, launchOf(place)));
    const { episode } = await ready(host);
    const bundle = "work";
    unwrap(await managed(host, { op: "reserve", bundle, ids: ["one"] }));
    expect(
      await managed(host, {
        op: "assign",
        launchKey,
        bundle,
        episode,
        id: "one",
        goal: "work",
        criteria: "proof",
      }),
    ).toMatchObject({ ok: false, error: { reason: "a launch that comes back takes no assignment" } });
    await settle(host, episode);
  },
  TEST_MS,
);
