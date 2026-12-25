import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { newScopes, scopeNamed } from "#adapters/systemd/_seat-scopes-fixtures.ts";
import { installScript, scratchFolders } from "#adapters/systemd/_seat-scopes-host.ts";
import { load } from "./_daemon-config-rig.ts";

/*
 * A spawn waits for the scan for a previous daemon's scopes, and is refused when the scan gives up. So the time the
 * daemon gives a scan must outlast a user manager that is merely slow, as one is on a loaded machine.
 */

const SLOW_SECONDS = 6;
const TEST_TIMEOUT_MS = 30_000;

setDefaultTimeout(TEST_TIMEOUT_MS);

const scratch = scratchFolders();
afterAll(scratch.removeAll);

test("a daemon told nothing waits for a systemctl that takes seconds to answer, and reads its answer", async () => {
  const survivor = scopeNamed("seatd-spawn-old-00000000.scope");
  const folder = await scratch.folderWith(["systemd-run", "true"], ["choom", "true"]);
  const answer = `Id=${survivor}\\nActiveState=active\\nSubState=running\\n`;
  await installScript(`${folder}/systemctl`, `#!/bin/sh\nsleep ${SLOW_SECONDS}\nprintf '${answer}'\n`);
  const { scopes } = newScopes({ binaryDirectories: [folder] });
  const scan = await scopes.listSurvivors(load().seatLimits.survivorScanTimeoutMs);
  expect(scan).toEqual({ kind: "known", scopes: [survivor] });
});
