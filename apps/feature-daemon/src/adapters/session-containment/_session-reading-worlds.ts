import { STRAY_PROGRAM } from "@seatd/host/_stray-world";
import { createSessionMembership } from "@seatd/host/session-membership";
import type { GroupWorld } from "#features/groups/group-containment.contract.ts";
import type { UsageProgram, UsageWorld } from "#features/usage/scope-usage.contract.ts";
import type { ScopeLeader } from "#features/usage/scope-usage.port.ts";
import { parseScopeName } from "#kernel/scope-name.ts";
import { parseSeatGroup, type SeatGroup } from "#kernel/seat-group.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { endAll, hostFacts, type Started, sessionScopesOf, startIn } from "./_session-worlds.ts";
import { createSessionGroups } from "./group-containment.adapter.ts";
import { createSessionScopeUsage } from "./scope-usage.adapter.ts";

/*
 * The real worlds of session containment's usage and group suites (.dev/plans/macos-support, milestone 10): Bun
 * programs started with a launch's variables, read back through this platform's ProcessFacts.
 */

const RUN_LENGTH = 6;
/** How long a busy program is given to use CPU between two reads. */
const BUSY_MOMENT_MS = 300;
const HELD_MEBIBYTES = 64;
const LIMITS = { stopTimeoutSeconds: 1 };

function seatNamed(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`not a seat's name: ${raw}`);
  }
  return parsed.value;
}

/** The argv of the program the usage suite asks for: Bun each time, writing `0` and `ready` once it runs as asked. */
function usageArgv(program: UsageProgram): readonly string[] {
  if (program === "holds") {
    const script =
      `globalThis.held = new Uint8Array(${HELD_MEBIBYTES} * 1048576).fill(1);` +
      " console.log('ready'); setInterval(() => {}, 1000000);";
    return [process.execPath, "--eval", script];
  }
  if (program === "busy") {
    return [process.execPath, "--eval", "console.log('ready'); for (;;) {}"];
  }
  return [...STRAY_PROGRAM, "idle"];
}

function emptyStarted(): Started {
  return { subprocesses: [], pids: [], scopes: new Set() };
}

/** Session scopes read by session usage; a stranger is a process carrying no scope at all. */
function sessionUsageWorld(): UsageWorld {
  const run = crypto.randomUUID().slice(0, RUN_LENGTH);
  const scopes = sessionScopesOf(`/tmp/seatd-session-usage-${run}`);
  const started = emptyStarted();
  let made = 0;
  return {
    usage: createSessionScopeUsage({
      facts: hostFacts,
      membership: createSessionMembership({ facts: hostFacts }),
    }),
    start: async (program: UsageProgram): Promise<ScopeLeader> => {
      made += 1;
      const launch = scopes.prepare(seatNamed(`usage-${run}-${made}`), LIMITS);
      if (launch === undefined) {
        throw new Error("session scopes started no scope");
      }
      const { leader } = await startIn(started, { launch, argv: usageArgv(program) });
      return { pid: leader, scope: launch.scope };
    },
    stranger: async (): Promise<ScopeLeader> => {
      const scope = parseScopeName(`seatd-spawn-usage-${run}-stranger.scope`);
      if (!scope.ok) {
        throw new Error("the stranger's scope id is not a seat scope's");
      }
      const { leader } = await startIn(started, {
        launch: { scope: scope.value, argvPrefix: [], env: {} },
        argv: [...STRAY_PROGRAM, "idle"],
      });
      return { pid: leader, scope: scope.value };
    },
    pass: (): Promise<void> => Bun.sleep(BUSY_MOMENT_MS),
    end: () => endAll(started),
  };
}

/** Groups read by their variable over session scopes, which cannot be capped. */
function sessionGroupWorld(): GroupWorld {
  const run = crypto.randomUUID().replace(/-/gu, "").slice(0, RUN_LENGTH);
  const scopes = sessionScopesOf(`/tmp/seatd-session-group-${run}`);
  const started = emptyStarted();
  const made: SeatGroup[] = [];
  return {
    groups: createSessionGroups({ facts: hostFacts, ownProcesses: () => [{ pid: process.pid }] }),
    hasGroupCaps: false,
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
      const launch = scopes.prepare(seatNamed(`group-${run}-${made.length}`), LIMITS, { group });
      if (launch === undefined) {
        throw new Error("session scopes started no scope");
      }
      await startIn(started, { launch, argv: [...STRAY_PROGRAM, "idle"] });
      return launch.scope;
    },
    end: () => endAll(started),
  };
}

export { sessionGroupWorld, sessionUsageWorld };
