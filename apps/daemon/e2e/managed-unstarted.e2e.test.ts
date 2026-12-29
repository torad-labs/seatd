import { managed } from "@seatd/client/seatd-client";
import { afterEach, expect, test } from "@seatd/host/_seated-tests";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { createCleanups } from "./_cleanups.ts";
import { PIPE_ENTRY } from "./_cli.ts";
import { unwrap } from "./_harness.ts";
import { DEADLINE, launchKey, managedFixture, ready, request } from "./_managed-pipe.ts";
import type { PlainDaemon, PlainPlace } from "./_plain-daemon.ts";

/*
 * A launch cut off before anything of it was started says so, and asked again it is started, once. One that failed
 * by itself, or whose seat went to another launch meanwhile, stays failed.
 */

const cleanups = createCleanups();
afterEach(cleanups.runAll);
const { home, boot } = managedFixture(cleanups);
const CUT_OFF = "kill -TERM $$; sleep 5";

/**
 * A daemon whose launcher is the real one behind a script that does `onFirstHelp` the first time it is asked what
 * it takes, and notes each session it is told to start.
 */
async function withLauncher(
  onFirstHelp: string,
): Promise<{ place: PlainPlace; daemon: PlainDaemon; starts(): Promise<number> }> {
  const place = await home();
  const path = `${place.home}/seatd-pipe`;
  const script = [
    "#!/bin/sh",
    'case "$*" in',
    `  --help) [ -e "$0.asked" ] || { touch "$0.asked"; ${onFirstHelp}; } ;;`,
    '  *--managed-v2*) echo start >> "$0.started" ;;',
    "esac",
    `exec ${PIPE_ENTRY} "$@"`,
  ];
  await Bun.write(path, `${script.join("\n")}\n`);
  expect(await Bun.spawn(["chmod", "700", path]).exited).toBe(0);
  const daemon = await boot(place, { [SEATD_VARIABLE.managedLauncher.current]: path });
  const starts = async (): Promise<number> => {
    const noted = Bun.file(`${path}.started`);
    if (!(await noted.exists())) {
      return 0;
    }
    return (await noted.text()).split("\n").filter((line) => line !== "").length;
  };
  return { place, daemon, starts };
}

test(
  "a launch whose launcher was stopped while it was asked says nothing was started, and asked again starts once",
  async () => {
    const { place, daemon, starts } = await withLauncher(CUT_OFF);
    const asked = request(place);
    const cut = unwrap(await managed(daemon.host, asked));
    expect(cut).toMatchObject({
      status: "failed",
      unstarted: true,
      reason: expect.stringContaining("--help ended with SIGTERM). No tool was started"),
    });
    // Looking at it starts nothing.
    expect(unwrap(await managed(daemon.host, { op: "inspect", launchKey }))).toEqual(cut);
    expect(await starts()).toBe(0);

    // What a try cut off one step later leaves behind: the launch's own workspace, made and empty.
    expect(await Bun.spawn(["mkdir", "-m", "700", cut.cwd]).exited).toBe(0);
    const again = await Promise.all([managed(daemon.host, asked), managed(daemon.host, asked)]);
    for (const reply of again) {
      expect(unwrap(reply).status).not.toBe("failed");
      expect(unwrap(reply)).not.toHaveProperty("unstarted");
    }
    expect(await ready(daemon.host)).toMatchObject({ cwd: cut.cwd, source: cut.source });
    expect(await starts()).toBe(1);
  },
  DEADLINE,
);

test(
  "a launcher that fails by itself stays failed, however often its launch is asked for",
  async () => {
    const { place, daemon, starts } = await withLauncher("exit 3");
    const failed = unwrap(await managed(daemon.host, request(place)));
    expect(failed).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("does not run: --help ended with 3"),
    });
    expect(failed).not.toHaveProperty("unstarted");
    // The launcher would answer by now. Nothing proves that the first try started nothing, so it is not tried.
    expect(unwrap(await managed(daemon.host, request(place)))).toEqual(failed);
    expect(await starts()).toBe(0);
  },
  DEADLINE,
);

test(
  "an unstarted launch whose seat went to another launch meanwhile has failed for good, and says which took it",
  async () => {
    const { place, daemon, starts } = await withLauncher(CUT_OFF);
    const asked = request(place);
    expect(unwrap(await managed(daemon.host, asked))).toMatchObject({ status: "failed", unstarted: true });
    const other = "managed-other";
    unwrap(await managed(daemon.host, { ...asked, launchKey: other, session: "run-b:producer" }));
    await ready(daemon.host, other);

    const late = unwrap(await managed(daemon.host, asked));
    expect(late).toMatchObject({
      status: "failed",
      reason: expect.stringContaining(`launch ${other} took seat ${asked.seat}`),
    });
    expect(late).not.toHaveProperty("unstarted");
    expect(unwrap(await managed(daemon.host, asked))).toEqual(late);
    expect(await starts()).toBe(1);
  },
  DEADLINE,
);
