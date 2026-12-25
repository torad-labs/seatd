import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { newScopes, scopeNamed } from "#adapters/systemd/_seat-scopes-fixtures.ts";
import { installScript, scratchFolders } from "#adapters/systemd/_seat-scopes-host.ts";
import { createSeatWorld, spawnRequest, until } from "./_seat-world.ts";
import { SCAN_WAIT_MS } from "./_seats-fixtures.ts";

/*
 * The scan for a previous daemon's scopes against a systemctl that takes longer than a spawn waits, as one does that
 * asks a slow user manager about many scopes: the seat service over the real systemd adapter. Killing such a scan would
 * leave the next spawn to start it from nothing, and refuse every one.
 */

/** Longer than a spawn waits, `SCAN_WAIT_MS`. */
const SLOW_SECONDS = 3;
const TEST_TIMEOUT_MS = 30_000;

setDefaultTimeout(TEST_TIMEOUT_MS);

const scratch = scratchFolders();
afterAll(scratch.removeAll);

test("a systemctl slower than a spawn waits is left to finish, and the next spawn is admitted by its answer", async () => {
  const survivor = scopeNamed("seatd-spawn-old-00000000.scope");
  const folder = await scratch.folderWith(["systemd-run", "true"], ["choom", "true"]);
  const answer = `Id=${survivor}\\nActiveState=active\\nSubState=running\\n`;
  await installScript(
    `${folder}/systemctl`,
    `#!/bin/sh\necho run >> ${folder}/runs\nsleep ${SLOW_SECONDS}\nprintf '${answer}'\n`,
  );
  const world = createSeatWorld({ isCapping: true });
  Object.assign(world.scopes, {
    listSurvivors: newScopes({ binaryDirectories: [folder] }).scopes.listSurvivors,
  });
  const timersBefore = world.clock.pendingTimers;
  const early = world.seats.spawn(spawnRequest("eli-1"));
  await until(() => world.clock.pendingTimers === timersBefore + 1);
  world.clock.advance(SCAN_WAIT_MS);
  const refused = await early;
  expect(refused.ok === false && refused.error.kind).toBe("capacityExhausted");
  await world.spawned(spawnRequest("eli-2"));
  expect(await world.seats.waitCapacity({ timeoutMs: 0 })).toMatchObject({
    reading: { occupied: 1, survivors: 1, isSurvivorSetKnown: true },
  });
  expect(await Bun.file(`${folder}/runs`).text()).toBe("run\n");
});
