import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { endOwned } from "../../acp/_acp-owned-processes.ts";
import { fixture } from "../../adapters/host-files/_native-fixture.ts";
import { desktopArgs, openChat } from "./_agy-stand-in-world.adapter.ts";

const LIMIT_MS = 60_000;
setDefaultTimeout(LIMIT_MS);
afterAll(endOwned);

/** The private folders a pipe gives its AGY, in the runtime folder it was told. */
function privateFolders(root: string): readonly string[] {
  return fixture.readdirSync(root).filter((name) => name.startsWith("seatd-pipe-launches-"));
}

test.each(["SIGTERM", "SIGHUP", "SIGINT"] as const)(
  "%s ends an open chat cleanly, also right after its caller hung up, and leaves no private folder",
  async (signal) => {
    for (const hasHungUp of [false, true]) {
      const chat = await openChat(desktopArgs);
      await chat.open();
      expect(privateFolders(chat.root)).toHaveLength(1);
      if (hasHungUp) {
        await chat.child.stdin.end();
      }
      chat.child.kill(signal);
      expect(await chat.child.exited).toBe(0);
      expect(privateFolders(chat.root)).toEqual([]);
      await chat.close();
    }
  },
);
