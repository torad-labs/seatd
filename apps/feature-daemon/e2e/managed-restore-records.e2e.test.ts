import { createSeatdClient, managed } from "@seatd/client/seatd-client";
import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import type { ManagedLaunch } from "@seatd/protocol/managed-pipes";
import { createCleanups } from "./_cleanups.ts";
import { unwrap } from "./_harness.ts";
import { until } from "./_holder-activity-rig.ts";
import { applied, launchKey, ready } from "./_managed-pipe.ts";
import {
  boot,
  home,
  inStore,
  inspect,
  killed,
  LIMIT,
  launchOf,
  once,
  SEAT,
  saved,
} from "./_managed-restore.ts";
import type { PlainPlace } from "./_plain-daemon.ts";

/* What a managed session that comes back left on record before its daemon ended: its Done, and its earlier input. */

const cleanups = createCleanups();
afterEach(cleanups.runAll);
const TEST_MS = 60_000;

test(
  "a session that said Done does not come back, also when its daemon ended before it stopped the seat",
  async () => {
    const place = await home(cleanups);
    const daemon = await boot(cleanups, place);
    const said = `${place.home}/token`;
    const telling = `printf %s "$SEATD_SEAT_TOKEN" > ${said}; exec sleep 600`;
    const asked = launchOf(place, ["/bin/sh", "-c", telling]);
    unwrap(await managed(daemon.host, { ...asked, template: { ...asked.template, adapter: "terminal" } }));
    const first = await ready(daemon.host);
    const token = await until(async () => {
      const file = Bun.file(said);
      if ((await file.exists()) && file.size > 0) {
        return await file.text();
      }
    }, "the session's token");
    const session = unwrap(await createSeatdClient({ socketPath: daemon.socketPath, token }));
    cleanups.add(() => session.close());
    unwrap(await session.done({ result: "all of it" }));
    await daemon.kill();
    expect(saved(place).receipt.restore?.state).toBe("armed");
    await killed(first);

    const { host } = await boot(cleanups, place);
    const over = await once(host, (row) => row.source !== first.source || row.restore?.state === "ended");
    expect(over).toMatchObject({ source: first.source, restore: { reason: "its session said Done" } });
  },
  TEST_MS,
);

/** A session that was sent an input and then lost its daemon and itself, with an episode after it as `next` says. */
async function followedBy(
  place: PlainPlace,
  next: Pick<ManagedLaunch, "status" | "restore"> & { readonly hasRun: boolean },
): Promise<void> {
  const daemon = await boot(cleanups, place);
  unwrap(await managed(daemon.host, launchOf(place)));
  const first = await ready(daemon.host);
  unwrap(await daemon.host.sendMessage({ seat: SEAT, text: "remember", idempotencyKey: "brief" }));
  expect(await applied(daemon.host)).toBe("applied");
  await daemon.kill();
  await killed(first);
  inStore(place, (store, lost) => {
    const { request, owner, seat, scope, run, receipt } = lost;
    const { episode: _episode, origin: _origin, generation: _generation, child: _child, ...rest } = receipt;
    const { hasRun, ...state } = next;
    const source = crypto.randomUUID();
    store.succeed(lost, {
      request,
      owner,
      seat,
      source,
      ...(hasRun && { scope }),
      run: { ...run, at: Date.now() },
      receipt: { ...rest, ...state, source, directory: `${first.directory}-next` },
    });
  });
}

test(
  "what an earlier episode did can be read before the next one has a journal",
  async () => {
    const place = await home(cleanups);
    // The second start in a row waits for 8 seconds, in which nothing of the episode is there.
    const restore = { state: "waiting", starts: 2, limit: LIMIT, reason: "a test" } as const;
    await followedBy(place, { status: "reserved", restore, hasRun: false });
    const { host } = await boot(cleanups, place);
    expect(await applied(host)).toBe("applied");
    expect(saved(place).receipt).toMatchObject({ status: "reserved", restore: { state: "waiting" } });
    unwrap(await host.kill(SEAT));
    expect((await inspect(host)).restore?.state).toBe("ended");
  },
  TEST_MS,
);

test(
  "what an earlier episode did can be read when the last one failed before it had a journal",
  async () => {
    const place = await home(cleanups);
    const restore = { state: "ended", starts: LIMIT, limit: LIMIT, reason: "a test" } as const;
    await followedBy(place, { status: "failed", restore, hasRun: true });
    const { host } = await boot(cleanups, place);
    expect(await applied(host)).toBe("applied");
    // One that no episode knows is still not said to be unsent.
    expect((await managed(host, { op: "lookup", launchKey, id: "other" })).ok).toBe(false);
  },
  TEST_MS,
);
