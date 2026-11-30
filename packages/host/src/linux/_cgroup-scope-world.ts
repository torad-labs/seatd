import { linesUntilReady, STRAY_ARGUMENTS, STRAY_PROGRAM } from "../_stray-world.ts";
import type {
  ContainmentWorld,
  NestedContainments,
  Stray,
  StrayContainment,
  WorldContainment,
  WorldLaunch,
} from "../containment-membership.contract.ts";
import { createCgroupMembership } from "./cgroup-membership.adapter.ts";
import { codeOf } from "./proc-root.ts";

/*
 * The real world Linux's ContainmentMembership passes its suite in (.dev/plans/macos-support, milestones 03 and 10):
 * systemd user scopes started by `systemd-run --scope`, where a user manager can start them.
 */

/** Above Linux's largest pid (2^22), so no process has it. */
const NO_SUCH_PID = 4_206_649;
/** How many characters of a random id tell one test's scope from another's. */
const UNIT_SUFFIX_LENGTH = 8;
/** How long a probe of the user manager may take before it counts as none. */
const PROBE_MS = 5000;

async function run(command: readonly string[]): Promise<void> {
  await Bun.spawn([...command], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).exited;
}

/** Whether this host has `systemd-run` and a user manager that answers, so a real scope can start. */
function hasUserManager(): boolean {
  if (Bun.which("systemd-run") === null || Bun.which("systemctl") === null) {
    return false;
  }
  try {
    const probe = Bun.spawnSync(["systemctl", "--user", "show-environment"], {
      stdout: "ignore",
      stderr: "ignore",
      timeout: PROBE_MS,
    });
    return probe.exitCode === 0;
  } catch (error) {
    const code = codeOf(error);
    if (code === "ENOENT" || code === "EACCES") {
      return false;
    }
    throw error;
  }
}

/** The first line a process writes, which the scope's shell writes once its child is started. */
async function firstLine(subprocess: Bun.Subprocess<"ignore", "pipe", "ignore">): Promise<string> {
  const reader = subprocess.stdout.getReader();
  let text = "";
  while (!text.includes("\n")) {
    const chunk = await reader.read();
    if (chunk.done) {
      break;
    }
    text += new TextDecoder().decode(chunk.value);
  }
  reader.releaseLock();
  return text.trim();
}

/**
 * One sleep started through `systemd-run --scope`, handed back at once: systemd-run moves itself into the scope it asked
 * for and only then becomes the sleep, so this is a launch with a wrapper.
 */
function launchThroughScope(scopes: {
  readonly units: Set<string>;
  stop(unit: string): Promise<void>;
}): WorldLaunch {
  const unit = `seatd-spawn-host-launch-${crypto.randomUUID().slice(0, UNIT_SUFFIX_LENGTH)}.scope`;
  scopes.units.add(unit);
  const launched = Bun.spawn(
    ["systemd-run", "--user", "--scope", "--quiet", `--unit=${unit}`, "sleep", "600"],
    {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    },
  );
  return {
    id: unit,
    pid: launched.pid,
    hasWrapper: true,
    end: async (): Promise<void> => {
      launched.kill("SIGKILL");
      await launched.exited;
      await scopes.stop(unit);
    },
  };
}

/** One real scope `unit` running the stray program with these arguments: its leader and what it wrote. */
async function strayScope(
  scopes: { readonly units: Set<string> },
  request: { readonly unit: string; readonly arguments: readonly string[] },
): Promise<{ readonly leader: number; readonly pids: readonly number[] }> {
  scopes.units.add(request.unit);
  const leader = Bun.spawn(
    [
      "systemd-run",
      "--user",
      "--scope",
      "--quiet",
      `--unit=${request.unit}`,
      ...STRAY_PROGRAM,
      ...request.arguments,
    ],
    { stdin: "ignore", stdout: "pipe", stderr: "ignore" },
  );
  return { leader: leader.pid, pids: await linesUntilReady(leader) };
}

/** A fresh unit name for one of this world's scopes. */
function unitNamed(role: string): string {
  return `seatd-spawn-host-${role}-${crypto.randomUUID().slice(0, UNIT_SUFFIX_LENGTH)}.scope`;
}

/** A scope whose leader started a process that strayed as asked. */
async function strayedScope(units: Set<string>, how: Stray): Promise<StrayContainment> {
  const id = unitNamed("stray");
  const started = await strayScope({ units }, { unit: id, arguments: [STRAY_ARGUMENTS[how]] });
  return { id, leader: started.leader, stray: started.pids[0] ?? 0 };
}

/** A scope whose leader started a process through `systemd-run --scope` into a second scope. */
async function nestedScopes(units: Set<string>): Promise<NestedContainments> {
  const [outerId, innerId] = [unitNamed("outer"), unitNamed("inner")];
  units.add(innerId);
  const inside = ["systemd-run", "--user", "--scope", "--quiet", `--unit=${innerId}`];
  const started = await strayScope({ units }, { unit: outerId, arguments: ["nested", ...inside] });
  return {
    outer: { id: outerId, leader: started.leader },
    inner: { id: innerId, pid: started.pids[0] ?? 0 },
  };
}

/** Real systemd scopes, each holding a shell that started a sleep: the shell is the leader, the sleep its child. */
function scopeWorld(): ContainmentWorld {
  const units = new Set<string>();
  const outsiders: Bun.Subprocess[] = [];
  const stop = async (unit: string): Promise<void> => {
    await run(["systemctl", "--user", "stop", "--", unit]);
    await run(["systemctl", "--user", "reset-failed", "--", unit]);
    units.delete(unit);
  };
  return {
    membership: createCgroupMembership(),
    contain: async (id?: string): Promise<WorldContainment> => {
      const unit =
        id ?? `seatd-spawn-host-contract-${crypto.randomUUID().slice(0, UNIT_SUFFIX_LENGTH)}.scope`;
      units.add(unit);
      const scope = Bun.spawn(
        [
          "systemd-run",
          "--user",
          "--scope",
          "--quiet",
          `--unit=${unit}`,
          "sh",
          "-c",
          "sleep 600 & echo $!; wait",
        ],
        { stdin: "ignore", stdout: "pipe", stderr: "ignore" },
      );
      const child = Number(await firstLine(scope));
      return {
        id: unit,
        leader: scope.pid,
        child,
        end: async (): Promise<void> => {
          await stop(unit);
          await scope.exited;
        },
      };
    },
    launch: () => Promise.resolve(launchThroughScope({ units, stop })),
    stray: (how: Stray): Promise<StrayContainment> => strayedScope(units, how),
    nest: (): Promise<NestedContainments> => nestedScopes(units),
    outsider: async (): Promise<number> => {
      const outsider = Bun.spawn(["sleep", "600"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
      outsiders.push(outsider);
      await Bun.sleep(1);
      return outsider.pid;
    },
    absentPid: (): number => NO_SUCH_PID,
    end: async (): Promise<void> => {
      for (const outsider of outsiders) {
        outsider.kill("SIGKILL");
      }
      await Promise.all([...units].map(stop));
      await Promise.all(outsiders.map((outsider) => outsider.exited));
    },
  };
}

export { hasUserManager, scopeWorld };
