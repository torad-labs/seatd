import { describe, expect, test } from "bun:test";
import { testsOn } from "../_platform-tests.ts";
import type {
  ContainmentWorld,
  NestedContainments,
  StrayContainment,
  WorldContainment,
  WorldLaunch,
} from "../containment-membership.contract.ts";
import { containmentMembershipContract } from "../containment-membership.contract.ts";
import type { Membership } from "../containment-membership.port.ts";
import { hasUserManager, scopeWorld } from "./_cgroup-scope-world.ts";
import { createCgroupMembership } from "./cgroup-membership.adapter.ts";

/*
 * Linux's ContainmentMembership passes the contract twice: over a /proc and a cgroup tree of files this test writes,
 * which hold no real process and run anywhere, and over real systemd scopes, where a user manager can start them.
 */

/** Pids the written tree gives its processes; no live process need have them, as nothing reads their stat. */
const FIRST_WRITTEN_PID = 7000;
/** Above Linux's largest pid (2^22), so no process has it. */
const NO_SUCH_PID = 4_206_649;
const SLICE = "user.slice";
/** The scope and leader whose own record the leader's cases write. */
const OWN_SCOPE = "seatd-spawn-own-1.scope";
const OWN_LEADER = 7100;
/** The process that started the leader, its parent, and the group it runs in. */
const LAUNCHER = 7050;
/** Room enough for one read of a written scope's members. */
const ROOMY = { processes: 8 } as const;
const LAUNCHER_GROUP = `0::/${SLICE}/user-1000.slice/user@1000.service/app.slice/seatd-holder.service\n`;

async function run(command: readonly string[]): Promise<void> {
  await Bun.spawn([...command], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).exited;
}

/** Writes scope `scope` holding these processes, each with its record naming the scope. */
async function writeScope(
  roots: { readonly procRoot: string; readonly cgroupRoot: string },
  request: { readonly scope: string; readonly pids: readonly number[] },
): Promise<void> {
  const group = `${SLICE}/${request.scope}`;
  await Bun.write(
    `${roots.cgroupRoot}/${group}/cgroup.procs`,
    request.pids.map((pid) => `${pid}\n`).join(""),
  );
  await Promise.all(
    request.pids.map((pid) => Bun.write(`${roots.procRoot}/${pid}/cgroup`, `12:pids:/x\n0::/${group}\n`)),
  );
}

/** The written tree's straying and nested containments: a cgroup keeps whatever its members start, however they stray. */
function writtenStrays(
  roots: { readonly procRoot: string; readonly cgroupRoot: string },
  next: { pid(): number; scope(role: string): string },
): Pick<ContainmentWorld, "stray" | "nest"> {
  return {
    stray: async (): Promise<StrayContainment> => {
      const strayed = { id: next.scope("strayed"), leader: next.pid(), stray: next.pid() };
      await writeScope(roots, { scope: strayed.id, pids: [strayed.leader, strayed.stray] });
      return strayed;
    },
    nest: async (): Promise<NestedContainments> => {
      const outer = { id: next.scope("outer"), leader: next.pid() };
      const inner = { id: next.scope("inner"), pid: next.pid() };
      await writeScope(roots, { scope: outer.id, pids: [outer.leader] });
      await writeScope(roots, { scope: inner.id, pids: [inner.pid] });
      return { outer, inner };
    },
  };
}

/**
 * A /proc and a cgroup tree written as files: each containment is a scope folder holding its leader, and a folder
 * nested in it holding the leader's child, so a read walks the nesting. An ended containment's folder is moved
 * aside, never removed, so the one made after it cannot be given the same inode.
 */
function writtenWorld(): ContainmentWorld {
  const folder = `/tmp/seatd-cgroup-world-${crypto.randomUUID()}`;
  const procRoot = `${folder}/proc`;
  const cgroupRoot = `${folder}/cgroup`;
  const pids = { last: FIRST_WRITTEN_PID };
  let made = 0;
  const pid = (): number => {
    pids.last += 1;
    return pids.last;
  };
  const place = (process: number, group: string): Promise<number> =>
    Bun.write(`${procRoot}/${process}/cgroup`, `12:pids:/x\n0::/${group}\n`);
  const scopeOf = (role: string): string => {
    made += 1;
    return `seatd-spawn-${role}-${made}.scope`;
  };
  return {
    membership: createCgroupMembership({ procRoot, cgroupRoot }),
    contain: async (id?: string): Promise<WorldContainment> => {
      made += 1;
      const scope = id ?? `seatd-spawn-world-${made}.scope`;
      const leader = pid();
      const child = pid();
      const scopeFolder = `${cgroupRoot}/${SLICE}/${scope}`;
      await Bun.write(`${scopeFolder}/cgroup.procs`, `${leader}\n`);
      await Bun.write(`${scopeFolder}/inner/cgroup.procs`, `${child}\n`);
      await place(leader, `${SLICE}/${scope}`);
      await place(child, `${SLICE}/${scope}/inner`);
      return {
        id: scope,
        leader,
        child,
        end: async (): Promise<void> => {
          await run(["mv", "--", scopeFolder, `${folder}/ended-${made}`]);
          await run(["rm", "-rf", "--", `${procRoot}/${leader}`, `${procRoot}/${child}`]);
        },
      };
    },
    // A written tree has its process's record before it is handed back: a launch with no wrapper.
    launch: async (): Promise<WorldLaunch> => {
      made += 1;
      const launched = { id: `seatd-spawn-launched-${made}.scope`, pid: pid() };
      await writeScope({ procRoot, cgroupRoot }, { scope: launched.id, pids: [launched.pid] });
      return {
        ...launched,
        hasWrapper: false,
        end: () => run(["rm", "-rf", "--", `${procRoot}/${launched.pid}`]),
      };
    },
    ...writtenStrays({ procRoot, cgroupRoot }, { pid, scope: scopeOf }),
    outsider: async (): Promise<number> => {
      const outsider = pid();
      await place(outsider, `${SLICE}/seatd-world-elsewhere.scope`);
      return outsider;
    },
    absentPid: (): number => NO_SUCH_PID,
    end: () => run(["rm", "-rf", "--", folder]),
  };
}

containmentMembershipContract("Linux, over a written cgroup tree", writtenWorld);

/** A /proc holding one leader's record alone, and what Linux's membership answers of that leader over it. */
async function leaderAnswerOver(record: string): Promise<{ readonly answer: string; end(): Promise<void> }> {
  const folder = `/tmp/seatd-cgroup-own-${crypto.randomUUID()}`;
  await Bun.write(`${folder}/proc/${OWN_LEADER}/cgroup`, record);
  const membership = createCgroupMembership({ procRoot: `${folder}/proc`, cgroupRoot: `${folder}/cgroup` });
  return {
    answer: membership.membership({ id: OWN_SCOPE, leader: OWN_LEADER }, OWN_LEADER),
    end: () => run(["rm", "-rf", "--", folder]),
  };
}

describe("Linux's membership of a leader, read from the leader's own record", () => {
  test("a leader whose record names another group has left, and is outside", async () => {
    const read = await leaderAnswerOver(`0::/${SLICE}/app.slice/elsewhere.scope\n`);
    await read.end();
    expect(read.answer).toBe("outside");
  });

  test("a leader whose record proves nothing, no unified line or a climb, is unknown, never outside", async () => {
    const noUnified = await leaderAnswerOver("12:pids:/x\n");
    const climbing = await leaderAnswerOver(`0::/${SLICE}/../elsewhere\n`);
    await Promise.all([noUnified.end(), climbing.end()]);
    expect([noUnified.answer, climbing.answer]).toEqual(["unknown", "unknown"]);
  });

  test("a pid of 0 or below, which names no process, is unknown", () => {
    const membership = createCgroupMembership({ procRoot: "/nonexistent", cgroupRoot: "/nonexistent" });
    expect(membership.membership({ id: OWN_SCOPE, leader: 0 }, 0)).toBe("unknown");
    expect(membership.membership({ id: OWN_SCOPE, leader: -1 }, -1)).toBe("unknown");
  });
});

/** The stat line of a leader whose parent is `parent`, as proc(5) writes it. */
function leaderStat(parent: number): string {
  return `${OWN_LEADER} (systemd-run) S ${parent} ${OWN_LEADER} ${OWN_LEADER} 0 -1 4194560 0 0 0 0 7 3 0 0 20 0 1 0 98765 0 0\n`;
}

/** The executable `systemd-run` is, as `/proc/<pid>/exe` names it. */
const WRAPPER = "/usr/bin/systemd-run";
/** The executable of the process that starts the leader, which a fork of it runs until it runs the wrapper. */
const LAUNCHER_PROGRAM = "/usr/local/bin/bun";

/**
 * A /proc where the leader, a child of the launcher, has the record `record`, runs `executable` where one is given,
 * and the launcher runs `LAUNCHER_PROGRAM` in `LAUNCHER_GROUP`; and what Linux's membership answers of that leader
 * over it, and of the members of its scope.
 */
async function startedLeaderOver(
  record: string,
  executable?: string,
): Promise<{ readonly answer: string; readonly members: string; end(): Promise<void> }> {
  const folder = `/tmp/seatd-cgroup-own-${crypto.randomUUID()}`;
  await Promise.all([
    Bun.write(`${folder}/proc/${OWN_LEADER}/cgroup`, record),
    Bun.write(`${folder}/proc/${OWN_LEADER}/stat`, leaderStat(LAUNCHER)),
    Bun.write(`${folder}/proc/${LAUNCHER}/cgroup`, LAUNCHER_GROUP),
  ]);
  await run(["ln", "-s", "--", LAUNCHER_PROGRAM, `${folder}/proc/${LAUNCHER}/exe`]);
  if (executable !== undefined) {
    await run(["ln", "-s", "--", executable, `${folder}/proc/${OWN_LEADER}/exe`]);
  }
  const membership = createCgroupMembership({ procRoot: `${folder}/proc`, cgroupRoot: `${folder}/cgroup` });
  const containment = { id: OWN_SCOPE, leader: OWN_LEADER };
  return {
    answer: membership.membership(containment, OWN_LEADER),
    members: membership.members(containment, ROOMY).kind,
    end: () => run(["rm", "-rf", "--", folder]),
  };
}

/**
 * What Linux's membership answers of a leader that runs `startsAs`, the wrapper or its launcher's program as a fork
 * that has run nothing yet, and is moved into its scope and runs its program while it is read. Its record is a FIFO,
 * so the move happens at the moment the record is read, written by a process of its own: before the record's line is
 * given ("first"), or right after it, before the read ends ("after").
 */
async function answerAsItMoves(moves: "first" | "after", startsAs: string = WRAPPER): Promise<Membership> {
  const folder = `/tmp/seatd-cgroup-own-${crypto.randomUUID()}`;
  const own = `${folder}/proc/${OWN_LEADER}`;
  await Promise.all([
    Bun.write(`${own}/stat`, leaderStat(LAUNCHER)),
    Bun.write(`${folder}/proc/${LAUNCHER}/cgroup`, LAUNCHER_GROUP),
  ]);
  await run(["ln", "-s", "--", LAUNCHER_PROGRAM, `${folder}/proc/${LAUNCHER}/exe`]);
  await run(["ln", "-s", "--", startsAs, `${own}/exe`]);
  await run(["mkfifo", "--", `${own}/cgroup`]);
  // systemd moves the wrapper into its scope, and the wrapper then runs the program.
  const move = `ln -sfn /usr/bin/sleep "${own}/exe"`;
  let steps = [`printf '%s' "${LAUNCHER_GROUP}" >&3`, move];
  if (moves === "first") {
    steps = [move, `printf '0::/${SLICE}/app.slice/${OWN_SCOPE}\\n' >&3`];
  }
  const mover = Bun.spawn(["sh", "-c", `exec 3>"${own}/cgroup"; ${steps.join("; ")}; exec 3>&-`]);
  const membership = createCgroupMembership({ procRoot: `${folder}/proc`, cgroupRoot: `${folder}/cgroup` });
  const answer = membership.membership({ id: OWN_SCOPE, leader: OWN_LEADER }, OWN_LEADER);
  await mover.exited;
  await run(["rm", "-rf", "--", folder]);
  return answer;
}

describe("Linux's membership of a leader not yet moved into its scope", () => {
  test("a leader moved into its scope and running its program while it is read is entering or inside, never outside", async () => {
    // Moved as its record is read: the record names the scope. Moved just after: the wrapper it still was is entering.
    expect([await answerAsItMoves("first"), await answerAsItMoves("after")]).toEqual(["inside", "entering"]);
  });

  test("a launch read before it runs the wrapper, then moved and running its program while it is read, is entering or inside, never outside", async () => {
    const answers = [
      await answerAsItMoves("first", LAUNCHER_PROGRAM),
      await answerAsItMoves("after", LAUNCHER_PROGRAM),
    ];
    expect(answers).toEqual(["inside", "entering"]);
  });

  test("a fork that has not run the wrapper yet, still its launcher's program in its launcher's group, is entering", async () => {
    // What a launch is between its fork and its running `systemd-run`, which a spawn may answer before.
    const read = await startedLeaderOver(LAUNCHER_GROUP, LAUNCHER_PROGRAM);
    await read.end();
    expect(read.answer).toBe("entering");
  });

  test("a process running its launcher's program in a group its launcher is not in has left, and is outside", async () => {
    const read = await startedLeaderOver(`0::/${SLICE}/app.slice/elsewhere.scope\n`, LAUNCHER_PROGRAM);
    await read.end();
    expect(read.answer).toBe("outside");
  });

  test("a leader still systemd-run in the group of the process that started it is entering, never outside, and its scope lists no one", async () => {
    // What `systemd-run --scope` is until systemd has made the scope and moved it in.
    const read = await startedLeaderOver(LAUNCHER_GROUP, WRAPPER);
    await read.end();
    expect(read.answer).toBe("entering");
    expect(read.members).toBe("unreadable");
  });

  test("a leader still systemd-run after its file was replaced, as an upgrade does, is entering", async () => {
    const read = await startedLeaderOver(LAUNCHER_GROUP, `${WRAPPER} (deleted)`);
    await read.end();
    expect(read.answer).toBe("entering");
  });

  test("a process in the group of the process that started it that is not systemd-run is outside, as almost every process is where its parent is", async () => {
    // A pid reused by another program, or a seat's program that wrote itself back into its launcher's group.
    const other = await startedLeaderOver(LAUNCHER_GROUP, "/usr/bin/sleep");
    const unreadable = await startedLeaderOver(LAUNCHER_GROUP);
    await Promise.all([other.end(), unreadable.end()]);
    expect([other.answer, unreadable.answer]).toEqual(["outside", "outside"]);
  });

  test("a leader in a group neither its scope nor the process that started it is in has left, and is outside", async () => {
    const read = await startedLeaderOver(`0::/${SLICE}/app.slice/elsewhere.scope\n`, WRAPPER);
    await read.end();
    expect(read.answer).toBe("outside");
  });

  test("a leader moved into its scope is inside, whatever group the process that started it is in", async () => {
    const read = await startedLeaderOver(`0::/${SLICE}/app.slice/${OWN_SCOPE}\n`);
    await read.end();
    expect(read.answer).toBe("inside");
  });
});

testsOn("linux", () => {
  const isScoped = hasUserManager();
  describe.skipIf(!isScoped)("real scopes", () => {
    containmentMembershipContract("Linux, over real systemd scopes", scopeWorld);
  });
});
