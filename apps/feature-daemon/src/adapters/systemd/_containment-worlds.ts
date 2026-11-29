import type { GroupWorld } from "#features/groups/group-containment.contract.ts";
import type { SeatScopes } from "#features/seats/seat-scopes.port.ts";
import type { UsageProgram, UsageWorld } from "#features/usage/scope-usage.contract.ts";
import type { ScopeLeader } from "#features/usage/scope-usage.port.ts";
import { parseScopeName, type ScopeName } from "#kernel/scope-name.ts";
import { parseSeatGroup, type SeatGroup } from "#kernel/seat-group.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { runToText } from "./_process-runs.ts";
import { linesUntilReady, programArgv, scopesOf } from "./_scope-world.ts";
import { sliceOfGroup } from "./group-slice-name.ts";
import { createSystemdGroupSlices } from "./group-slices.adapter.ts";
import { createCgroupScopeUsage } from "./scope-usage.adapter.ts";

/*
 * The real worlds of the usage and group suites (.dev/plans/macos-support, milestone 04): systemd user scopes the seat
 * adapter starts, read through their cgroup files, and the groups' user slices. They need a user manager.
 */

const RUN_LENGTH = 6;
/** How long a busy program is given to use CPU between two reads. */
const BUSY_MOMENT_MS = 300;
/** How long usage waits for a leader to enter its scope here: a stranger never does. */
const ENTRY_WAIT_MS = 200;
const HELD_MEBIBYTES = 64;
const LIMITS = { stopTimeoutSeconds: 1 };

function seatNamed(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`not a seat's name: ${raw}`);
  }
  return parsed.value;
}

/** The argv of the program the usage suite asks for. */
function usageArgv(program: UsageProgram): readonly string[] {
  if (program === "holds") {
    // It holds the memory before it says it is ready, so the read after the start sees it held.
    const script = [
      `globalThis.held = new Uint8Array(${HELD_MEBIBYTES} * 1048576).fill(1);`,
      "console.log(0);",
      "console.log('ready');",
      "setInterval(() => {}, 1000000);",
    ].join(" ");
    return [process.execPath, "-e", script];
  }
  if (program === "busy") {
    return ["/bin/sh", "-c", "echo 0; echo ready; while :; do :; done"];
  }
  return programArgv({ kind: "idle" });
}

/** What a world starts in a scope: its program, and the group it runs in, if any. */
interface ScopedStart {
  readonly program: readonly string[];
  readonly group?: SeatGroup;
}

/** A program started in its scope. */
interface StartedInScope {
  readonly scope: ScopeName;
  readonly leader: number;
}

/** The scopes a world starts programs in, each started process kept for the world's end. */
function startedScopes(scopes: SeatScopes): {
  start(seat: string, options: ScopedStart): Promise<StartedInScope>;
  end(): Promise<void>;
} {
  const started: { readonly scope: ScopeName; readonly subprocess: Bun.Subprocess }[] = [];
  return {
    start: async (seat: string, options: ScopedStart): Promise<StartedInScope> => {
      const launch = scopes.prepare(seatNamed(seat), LIMITS, { group: options.group });
      if (launch === undefined) {
        throw new Error("the systemd scopes started no scope");
      }
      const subprocess = Bun.spawn([...launch.argvPrefix, ...options.program], {
        env: { ...Bun.env, ...launch.env },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "ignore",
      });
      started.push({ scope: launch.scope, subprocess });
      await linesUntilReady(subprocess);
      return { scope: launch.scope, leader: subprocess.pid };
    },
    end: async (): Promise<void> => {
      await Promise.all(
        started.map(async ({ scope, subprocess }): Promise<void> => {
          await runToText(["systemctl", "--user", "kill", "--signal=SIGKILL", scope]);
          await runToText(["systemctl", "--user", "stop", scope]);
          subprocess.kill("SIGKILL");
          await subprocess.exited;
        }),
      );
    },
  };
}

/** Real scopes read by the cgroup usage adapter; a stranger is a process outside every scope. */
function realUsageWorld(): UsageWorld {
  const run = crypto.randomUUID().slice(0, RUN_LENGTH);
  const scopes = startedScopes(scopesOf(`/tmp/seatd-usage-world-${run}`));
  const strangers: Bun.Subprocess[] = [];
  let made = 0;
  return {
    usage: createCgroupScopeUsage({ entryWaitMs: ENTRY_WAIT_MS }),
    start: async (program: UsageProgram): Promise<ScopeLeader> => {
      made += 1;
      const { scope, leader } = await scopes.start(`usage-${run}-${made}`, { program: usageArgv(program) });
      return { pid: leader, scope };
    },
    stranger: async (): Promise<ScopeLeader> => {
      const stranger = Bun.spawn(["sleep", "600"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
      strangers.push(stranger);
      const scope = parseScopeName(`seatd-spawn-usage-${run}-stranger.scope`);
      if (!scope.ok) {
        throw new Error("the stranger's scope id is not a seat scope's");
      }
      await Bun.sleep(1);
      return { pid: stranger.pid, scope: scope.value };
    },
    pass: (): Promise<void> => Bun.sleep(BUSY_MOMENT_MS),
    end: async (): Promise<void> => {
      for (const stranger of strangers) {
        stranger.kill("SIGKILL");
      }
      await scopes.end();
    },
  };
}

/** Real groups' user slices, each named for this run, capped and stopped again at the world's end. */
function realGroupWorld(): GroupWorld {
  const run = crypto.randomUUID().replace(/-/gu, "").slice(0, RUN_LENGTH);
  const scopes = startedScopes(scopesOf(`/tmp/seatd-group-world-${run}`));
  const made: SeatGroup[] = [];
  return {
    groups: createSystemdGroupSlices({ controlEnv: undefined }),
    hasGroupCaps: true,
    group: (outer?: SeatGroup): SeatGroup => {
      const raw = [outer ?? `contract${run}`, `g${made.length}`].join("-");
      const group = parseSeatGroup(raw);
      if (!group.ok) {
        throw new Error(`the group world made a name that is not a group's: ${raw}`);
      }
      made.push(group.value);
      return group.value;
    },
    place: async (group: SeatGroup): Promise<string> => {
      const argv = programArgv({ kind: "idle" });
      const { scope } = await scopes.start(`group-${run}-${made.length}`, { program: argv, group });
      return scope;
    },
    end: async (): Promise<void> => {
      await scopes.end();
      for (const group of made.reverse()) {
        await runToText(["systemctl", "--user", "stop", sliceOfGroup(group)]);
        await runToText(["systemctl", "--user", "revert", sliceOfGroup(group)]);
      }
    },
  };
}

export { realGroupWorld, realUsageWorld };
