import { expect, test } from "bun:test";
import { restoreStore, storedRun } from "../src/adapters/sqlite/_stored-run.ts";
import { isolated, LIMIT_MS, snapshot } from "./_program-session.ts";

const STORE_FILES = ["workflows.sqlite", "workflows.sqlite-wal", "workflows.sqlite-shm"];
const RELEASES = ["v0.4.1", "v0.5.0", "v0.5.1"];
/** What settlement saved beside each cleanup result before a failed cleanup could keep the result. */
const SAVED = {
  proven: { settled: true, isRetired: true },
  failed: { settled: true, isRetired: false, fault: "Error: release refused" },
} as const;
const STORED = RELEASES.flatMap((release) => [`${release}-proven`, `${release}-failed`]);

test.each(STORED)(
  "the daemon serves the run that %s stored, with the result and the cleanup that release recorded",
  async (name) => {
    const stored = await storedRun(name);
    await using resources = new AsyncDisposableStack();
    const session = await isolated(resources);
    const { root } = session.daemon.place;
    await session.daemon.kill();
    for (const file of STORE_FILES) {
      const left = Bun.file(`${root}/${file}`);
      if (await left.exists()) {
        await left.delete();
      }
    }
    restoreStore(`${root}/workflows.sqlite`, stored);

    const daemon = await session.restart();
    const shown = await snapshot(daemon, stored.run);
    expect(shown.cut).toMatchObject({ ...stored.cut });
    expect(shown.endpoint).toMatchObject({ ...SAVED[stored.kind] });
    expect(shown.endpoint.cleanupFault).toBeUndefined();
    expect(await daemon.host.programs.list()).toContainEqual(stored.run);
    const replayed = await daemon.host.programs.replay({ id: stored.run });
    expect(replayed).toEqual(JSON.parse(JSON.stringify(shown.cut)));
  },
  LIMIT_MS,
);
