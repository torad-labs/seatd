import { afterAll, describe, expect, test } from "@seatd/host/_linux-tests";
import { testsOn } from "@seatd/host/_platform-tests";
import { removeScratch, scratchProgram } from "@seatd/host/linux/_scratch-program";
import {
  type ManagerState,
  type UserManagerWorld,
  userManagerContract,
} from "#features/daemon/user-manager.contract.ts";
import type { UserManager } from "#features/daemon/user-manager.port.ts";
import { createMemoryLogger, type MemoryLogger } from "#kernel/logger.memory.ts";
import { createUserManagerSystemd } from "./user-manager.adapter.ts";

/*
 * The user manager asked through a stand-in systemctl, a shell script in a scratch folder, so each state the
 * manager can print, a systemctl that hangs and one that is missing are all met on any Linux host. It is systemd's
 * adapter, so it runs on Linux alone (macOS plan, milestone 08, class B).
 */

const RUNTIME_DIR = "/run/user/seatd-test";
/** The environment the daemon hands systemctl, which the stand-in checks it was given. */
// The variables are spelled as the environment spells them, which the naming rule reads as property names.
const ENV: Readonly<Record<string, string>> = Object.fromEntries([
  ["PATH", "/usr/bin:/bin"],
  ["XDG_RUNTIME_DIR", RUNTIME_DIR],
]);
/** A stand-in that hangs is killed at this, well before its own sleep ends. */
const SHORT_TIMEOUT_MS = 200;
const COULD_NOT_READ = "the user manager's state could not be read; this stop is taken as the daemon's own";

const folders: string[] = [];

// The tests of an integration file run at once (bunfig.toml, concurrentTestGlob), so the folders go when all
// of them are done: removed after each, one test's would go while another still runs its systemctl. The
// folders are made by @seatd/host's scratch-program helper, with the file system alone, never a spawn.
afterAll(() => {
  for (const made of folders.splice(0)) {
    removeScratch(made);
  }
});

/** A scratch folder holding a systemctl that runs `body`, and the path each run of it adds a line to. */
function folderWithSystemctl(body: string): { readonly folder: string; readonly marker: string } {
  // The script finds its own folder from $0, so the marker beside it is named before the folder exists.
  const script = `echo asked >> "$(dirname "$0")/ran"\n${body}`;
  const { folder } = scratchProgram("seatd-user-manager", { name: "systemctl", body: script });
  folders.push(folder);
  return { folder, marker: `${folder}/ran` };
}

/** A stand-in that prints `state` when asked for the user manager's state with the daemon's environment. */
function printing(state: string, code: number): string {
  return [
    `if [ "$1 $2" = "--user is-system-running" ] && [ "$XDG_RUNTIME_DIR" = "${RUNTIME_DIR}" ]; then`,
    `  echo ${state}; exit ${code}`,
    "fi",
    "echo 'asked something else' >&2; exit 2",
  ].join("\n");
}

function managerOver(
  folder: string,
  options: { readonly isService?: boolean; readonly timeoutMs?: number; readonly logger?: MemoryLogger } = {},
): ReturnType<typeof createUserManagerSystemd> {
  return createUserManagerSystemd({
    isService: options.isService ?? true,
    env: ENV,
    logger: options.logger ?? createMemoryLogger(),
    binaryDirectories: [folder],
    timeoutMs: options.timeoutMs,
  });
}

/** What the stand-in runs for each state the suite stages. */
const STAGED: Readonly<Record<ManagerState, string>> = {
  running: printing("running", 0),
  // While one unit stops, the manager itself still runs, and says so.
  stoppingOne: printing("running", 0),
  stoppingEverything: printing("stopping", 1),
  // The stand-in itself hangs, as a systemctl that does not answer does, so the kill at the limit closes its output.
  silent: "exec sleep 10",
  unreachable: "echo 'Failed to connect to bus' >&2; exit 1",
};

async function linesIn(path: string): Promise<number> {
  const file = Bun.file(path);
  if (!(await file.exists())) {
    return 0;
  }
  return (await file.text()).split("\n").filter((line) => line.length > 0).length;
}

/** systemd played by a stand-in systemctl per adapter, killed at the suite's short limit. */
function systemdWorld(): UserManagerWorld {
  const markers: string[] = [];
  const over = (body: string, isService: boolean): Promise<UserManager> => {
    const { folder, marker } = folderWithSystemctl(body);
    markers.push(marker);
    return Promise.resolve(managerOver(folder, { isService, timeoutMs: SHORT_TIMEOUT_MS }));
  };
  return {
    limitMs: SHORT_TIMEOUT_MS,
    now: (): number => performance.now(),
    pass: (): Promise<void> => Promise.resolve(),
    unmanaged: (): Promise<UserManager> => over(STAGED.stoppingEverything, false),
    managed: (state: ManagerState): Promise<UserManager> => over(STAGED[state], true),
    asked: async (): Promise<number> =>
      (await Promise.all(markers.map(linesIn))).reduce((sum, lines) => sum + lines, 0),
    end: (): Promise<void> => Promise.resolve(),
  };
}

testsOn("linux", () => {
  userManagerContract("systemd, through a stand-in systemctl", systemdWorld, {
    canStageStoppingEverything: true,
  });
});

describe("the systemd user manager, asked", () => {
  test("is stopping when systemctl prints stopping, as it does with exit 1 while the manager stops every unit", async () => {
    const { folder } = folderWithSystemctl(printing("stopping", 1));

    expect(await managerOver(folder).isStopping()).toBe(true);
  });

  test("is not stopping while it runs, degraded or not", async () => {
    const running = folderWithSystemctl(printing("running", 0));
    const degraded = folderWithSystemctl(printing("degraded", 1));

    expect([
      await managerOver(running.folder).isStopping(),
      await managerOver(degraded.folder).isStopping(),
    ]).toEqual([false, false]);
  });
});

describe("the systemd user manager, when it cannot be asked", () => {
  test("answers false, and logs why, when systemctl prints no state", async () => {
    const logger = createMemoryLogger();
    const { folder } = folderWithSystemctl("echo 'Failed to connect to bus' >&2; exit 1");

    expect(await managerOver(folder, { logger }).isStopping()).toBe(false);
    expect(logger.lines()).toEqual([
      {
        level: "warn",
        message: COULD_NOT_READ,
        fields: { reason: "systemctl printed no state: Failed to connect to bus" },
      },
    ]);
  });

  test("answers false, and logs it, when systemctl outlives its timeout", async () => {
    const logger = createMemoryLogger();
    const { folder } = folderWithSystemctl("sleep 10; echo stopping");

    expect(await managerOver(folder, { logger, timeoutMs: SHORT_TIMEOUT_MS }).isStopping()).toBe(false);
    expect(logger.lines()).toEqual([
      { level: "warn", message: COULD_NOT_READ, fields: { reason: "systemctl was killed by SIGKILL" } },
    ]);
  });

  test("asks nothing of a daemon that is no service, which no user manager stops", async () => {
    const { folder, marker } = folderWithSystemctl(printing("stopping", 1));

    expect(await managerOver(folder, { isService: false }).isStopping()).toBe(false);
    expect(await Bun.file(marker).exists()).toBe(false);
  });

  test("answers false, and logs it, when no systemctl is found", async () => {
    const logger = createMemoryLogger();
    // A folder with a program of another name, so the lookup finds no systemctl there.
    const empty = scratchProgram("seatd-user-manager-empty", {
      name: "not-systemctl",
      body: "exit 0",
    }).folder;
    folders.push(empty);

    expect(await managerOver(empty, { logger }).isStopping()).toBe(false);
    expect(logger.lines()).toEqual([
      {
        level: "warn",
        message: "systemctl was not found; this stop is taken as the daemon's own",
        fields: { directories: [empty] },
      },
    ]);
  });
});
