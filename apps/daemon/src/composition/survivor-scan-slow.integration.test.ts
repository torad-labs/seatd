import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { newScopes } from "#adapters/systemd/_seat-scopes-fixtures.ts";
import { installScript, scratchFolders } from "#adapters/systemd/_seat-scopes-host.ts";
import { scopeNamed } from "#kernel/_seat-names.ts";
import { createSeatWorld, spawnRequest, until } from "./_seat-world.ts";
import { SCAN_WAIT_MS } from "./_seats-fixtures.ts";

/*
 * The scan for a previous daemon's scopes against a systemctl that takes longer than a spawn waits, as one does that
 * asks a slow user manager about many scopes: the seat service over the real systemd adapter. Killing such a scan would
 * leave the next spawn to start it from nothing, and admit none.
 */

/** Longer than one look at the scan takes, `SCAN_WAIT_MS`. */
const SLOW_SECONDS = 3;
const TEST_TIMEOUT_MS = 30_000;

setDefaultTimeout(TEST_TIMEOUT_MS);

const scratch = scratchFolders();
afterAll(scratch.removeAll);

test("a systemctl slower than one look is left to finish, and the spawn that waits is admitted by its answer", async () => {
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
  const early = world.seats.spawn(spawnRequest("lab-1"));
  await until(() => world.clock.pendingTimers === timersBefore + 1);
  world.clock.advance(SCAN_WAIT_MS);
  expect((await early).ok).toBe(true);
  expect(await world.seats.waitCapacity({ timeoutMs: 0 })).toMatchObject({
    reading: { occupied: 1, survivors: 1, isSurvivorSetKnown: true },
  });
  expect(await Bun.file(`${folder}/runs`).text()).toBe("run\n");
});
