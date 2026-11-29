import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { createCleanups } from "./_cleanups.ts";
import { bootDaemon, drive, makeHome, scriptOf, unwrap } from "./_harness.ts";
import { CLEAR_SCREEN } from "./_terminal-codes.ts";

const cleanups = createCleanups();
afterEach(cleanups.runAll);

function composer(input = ""): string {
  return `${CLEAR_SCREEN}Synthetic transcript remains\r\n───────────────────────── demo ─────\r\n❯ ${input}\r\n────────────────────────────────────────`;
}

test("SIGHUP adds and removes a wrapper's input-region profile on its already-running process", async () => {
  const home = await makeHome();
  cleanups.add(home.remove);
  const executable = `${home.providerBinDir}/new-head`;
  await Bun.write(executable, "");
  expect(await Bun.spawn(["chmod", "755", executable]).exited).toBe(0);
  const typed = "Benign synthetic transport check";
  const daemon = await bootDaemon(home, {
    scriptFor: scriptOf([composer(), composer(), composer(typed), composer(), composer()]),
  });
  cleanups.add(() => daemon.stop().then(() => undefined));
  unwrap(await daemon.host.spawn({ seat: "wrapped", provider: executable }));
  const submit = (): ReturnType<typeof daemon.host.submit> =>
    drive(daemon.root, daemon.host.submit({ seat: "wrapped", text: typed }));
  expect(unwrap(await submit())).toMatchObject({ isSubmitted: false, attempts: 0 });

  const file = Bun.file(`${home.rootDir}/harness-profiles.json`);
  await Bun.write(file, JSON.stringify([{ provider: "claude", executableAliases: ["new-head"] }]));
  await daemon.root.signals.reload();
  expect(unwrap(await submit())).toMatchObject({ isSubmitted: true, attempts: 1 });
  expect(unwrap(await daemon.host.alive("wrapped")).isAlive).toBe(true);

  await file.delete();
  await daemon.root.signals.reload();
  expect(unwrap(await submit())).toMatchObject({ isSubmitted: false, attempts: 0 });
});
