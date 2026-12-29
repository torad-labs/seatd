import { afterEach, describe, expect, setDefaultTimeout, test } from "@seatd/host/_seated-tests";
import { readBuildsResult } from "@seatd/protocol/verb-builds";
import { createTestRoot } from "#composition/test-root.ts";
import { awaitValue } from "./_awaits.ts";
import { createCleanups } from "./_cleanups.ts";
import { drive, unwrap } from "./_harness.ts";
import {
  hashShowing,
  memoryHolder,
  memoryHolderRig,
  printBeforeAnswer,
  SEAT,
  terminalOf,
} from "./_memory-holder-rig.ts";

/*
 * The terminal holder under a running daemon, over a memory holder through the real socket, the real screen
 * engine and the real database: the checkpoints that keep each replay short, a new seat's first output, a
 * holder never reached, and the builds a daemon names.
 */

const encoder = new TextEncoder();
/** How often a changed screen is checkpointed. */
const CHECKPOINT_INTERVAL_MS = 30_000;

// A test boots a daemon over a holder and waits on its checkpoints and stops, which took over Bun's default 5 s at a load near 170.
const TEST_TIMEOUT_MS = 30_000;

setDefaultTimeout(TEST_TIMEOUT_MS);

const cleanups = createCleanups();
const { freshHome, bootOver } = memoryHolderRig(cleanups);

afterEach(cleanups.runAll);

describe("the terminal holder while a daemon runs", () => {
  test("pre-spawn output is visible and every changed screen is checkpointed once at its current offset", async () => {
    const home = await freshHome();
    const holder = memoryHolder();
    printBeforeAnswer(holder, encoder.encode("READY before the answer"));
    const daemon = await bootOver(home, holder);
    const spawned = unwrap(await daemon.host.spawn({ seat: SEAT, provider: "claude" }));
    const terminal = terminalOf(holder, spawned.pid);
    expect(await hashShowing(daemon, "READY before the answer")).toBeString();
    terminal.emit(encoder.encode("first screen"));
    await hashShowing(daemon, "first screen");
    expect(terminal.checkpoint).toBeUndefined();

    const checkpointed = await awaitValue(daemon, () => terminal.checkpoint, {
      what: "the first checkpoint",
    });
    expect(checkpointed).toMatchObject({ offset: terminal.offset, size: { cols: 80, rows: 24 } });
    daemon.root.clock.advance(CHECKPOINT_INTERVAL_MS);
    await Bun.sleep(1);
    expect(terminal.checkpoint).toBe(checkpointed);

    terminal.emit(encoder.encode(" and the next"));
    await hashShowing(daemon, "and the next");
    const next = await awaitValue(
      daemon,
      () => {
        if (terminal.checkpoint === checkpointed) {
          return;
        }
        return terminal.checkpoint;
      },
      { what: "the next checkpoint" },
    );
    expect(next.offset).toBe(terminal.offset);
  });
});

describe("a daemon that cannot reach its holder", () => {
  test("a daemon that cannot reach its holder ends its start with exit 1 and publishes no token", async () => {
    const home = await freshHome();
    const holder = memoryHolder();
    holder.isReachable = false;
    const root = await createTestRoot({
      rootDir: home.rootDir,
      providerBinDir: home.providerBinDir,
      holder: () => holder,
    });
    cleanups.add(async () => {
      await root[Symbol.asyncDispose]();
    });
    expect(await drive(root, root.run())).toBe(1);
    expect(await Bun.file(root.config.hostTokenPath).exists()).toBe(false);
  });
});

describe("the builds a running daemon names", () => {
  test("builds reports the exact welcome identity and null for an older holder that sends none", async () => {
    const holderBuild = {
      kind: "built",
      version: "0.1.1",
      commit: "74dc550",
      dirty: false,
      bun: "1.4.5",
      id: "kept-holder",
    } as const;
    const daemon = await bootOver(await freshHome(), memoryHolder(holderBuild));

    expect(daemon.host.hello.capabilities).toContain("builds");
    expect(unwrap(await daemon.host.call("builds", { read: readBuildsResult }))).toEqual({
      daemon: { kind: "source", bun: Bun.version },
      holder: holderBuild,
    });

    const older = await bootOver(await freshHome(), memoryHolder());

    expect(unwrap(await older.host.call("builds", { read: readBuildsResult })).holder).toBeNull();
  });
});
