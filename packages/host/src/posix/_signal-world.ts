import type { ProcessFacts, Read } from "../process-facts.port.ts";
import type { LeftGroup, SignalChild, SignalWorld } from "../process-signals.contract.ts";
import type { ExactProcess, ProcessSignals } from "../process-signals.port.ts";
import { createProcessSignals } from "./process-signals.adapter.ts";

/*
 * The running kernel's situations for process-signals.contract.ts, made of real processes: perl, on every host seatd
 * supports, forks children it never reaps, so a zombie and a group whose leader is one are the kernel's own.
 */

/** How often a wait reads again, how long a zombie or a sudo is waited for, and how long the zombie-to-be runs first. */
const POLL_MS = 20;
const SETTLE_MS = 5000;
const ZOMBIE_AFTER_S = 1;
const INIT_PID = 1;

/** A child that exits after a while and is never reaped, its pid written first. */
const ZOMBIE = `$|=1; my $c = fork; if (!$c) { select(undef, undef, undef, ${ZOMBIE_AFTER_S}); exit 0 } print "$c\\n"; sleep 600`;
/** A child that leads a group of its own, leaves a member running in it and exits, never reaped: both pids written. */
const ZOMBIE_LED = `$|=1; my $l = fork; if (!$l) { setpgrp(0, 0); my $m = fork; if (!$m) { exec "sleep", "600" } print "$$ $m\\n"; exit 0 } sleep 600`;
/** A shell in a session of its own that leaves a member running in its group and exits, to be reaped by Bun. */
const REAPED_LED = "sleep 600 >/dev/null 2>&1 & echo $!";
/** What the command sudo runs writes once it runs, and the shell's line of sudo's pid: sudo prints neither itself. */
const STARTED = "seatd-test: the command runs";
const SUDO_PID = /^seatd-test: sudo is (?<pid>\d+)$/u;
/**
 * The same, its member sudo running a command as root, without a password, which says when it runs. Until then sudo
 * takes root's real user id and gives it back several times, and macOS refuses this user's signal each time it holds
 * it; a signal taken once says nothing of the next. The command ends by itself soon, as a SIGKILL of sudo would leave
 * it running.
 */
const RUN_AS_ANOTHER_LED = `sudo -n sh -c 'echo "${STARTED}"; exec sleep 30 >/dev/null' 2>/dev/null & echo "seatd-test: sudo is $!"`;

/** Whether this user may run a shell as root here without a password, as RUN_AS_ANOTHER_LED does, asked once. */
const sudoHere: { isAllowed?: boolean } = {};

function canSudoHere(): boolean {
  if (sudoHere.isAllowed === undefined) {
    const sudo = Bun.which("sudo");
    sudoHere.isAllowed =
      sudo !== null &&
      Bun.spawnSync([sudo, "-n", "sh", "-c", "true"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" })
        .success;
  }
  return sudoHere.isAllowed;
}

type Piped = Bun.Subprocess<"ignore", "pipe", "ignore">;

/** The whole lines `child` has written once they are enough, or when its output ends. */
async function linesUntil(
  child: Piped,
  isEnough: (lines: readonly string[]) => boolean,
): Promise<readonly string[]> {
  let lines: readonly string[] = [];
  let written = "";
  for await (const chunk of child.stdout) {
    written += new TextDecoder().decode(chunk);
    lines = written.split("\n").slice(0, -1);
    if (isEnough(lines)) {
      break;
    }
  }
  return lines;
}

async function firstLine(child: Piped): Promise<string> {
  const [line = ""] = await linesUntil(child, (lines) => lines.length > 0);
  return line;
}

async function waitUntil(isDone: () => boolean, withinMs: number): Promise<boolean> {
  const until = Date.now() + withinMs;
  while (!isDone()) {
    if (Date.now() > until) {
      return false;
    }
    await Bun.sleep(POLL_MS);
  }
  return true;
}

function known<Value>(read: Read<Value>): Value {
  if (read.kind !== "known") {
    throw new Error(`expected a known read, read ${JSON.stringify(read)}`);
  }
  return read.value;
}

/** A process that is not this test's child: it has ended once its life is no longer alive. */
function watched(signals: ProcessSignals, life: ExactProcess): SignalChild {
  return {
    pid: life.pid,
    hasEnded: (withinMs: number): Promise<boolean> =>
      waitUntil(() => signals.presenceOf(life) !== "alive", withinMs),
  };
}

/** What one world started, and what it reads them with. */
interface Lab {
  readonly signals: ProcessSignals;
  readonly facts: Pick<ProcessFacts, "fact" | "identity" | "inGroup" | "isExitedUnreaped">;
  readonly owned: Bun.Subprocess[];
  readonly members: ExactProcess[];
}

function spawnIn(lab: Lab, start: { readonly argv: readonly string[]; readonly isDetached: boolean }): Piped {
  const child = Bun.spawn([...start.argv], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    detached: start.isDetached,
  });
  lab.owned.push(child);
  return child;
}

/** Waits until `pid` is a zombie. macOS shows no live row of a process from the moment its exit begins, before it is one. */
async function untilZombie(lab: Lab, pid: number): Promise<void> {
  if (!(await waitUntil(() => lab.facts.isExitedUnreaped?.(pid) === true, SETTLE_MS))) {
    throw new Error(`process ${pid} never became a zombie`);
  }
}

/** A member a group's leader left running, ended with the world. */
function memberIn(lab: Lab, pid: number): SignalChild {
  const life = known(lab.signals.lifeOf(pid));
  lab.members.push(life);
  return watched(lab.signals, life);
}

function runningIn(lab: Lab): Promise<SignalChild> {
  const child = spawnIn(lab, { argv: ["sleep", "600"], isDetached: true });
  return Promise.resolve({
    pid: child.pid,
    hasEnded: (withinMs: number): Promise<boolean> =>
      Promise.race([child.exited.then(() => true), Bun.sleep(withinMs).then(() => false)]),
  });
}

async function reapedIn(lab: Lab): Promise<number> {
  const child = spawnIn(lab, { argv: ["sleep", "600"], isDetached: false });
  child.kill("SIGKILL");
  await child.exited;
  return child.pid;
}

async function zombieIn(lab: Lab): Promise<ExactProcess> {
  const pid = Number(await firstLine(spawnIn(lab, { argv: ["perl", "-e", ZOMBIE], isDetached: false })));
  const life = known(lab.signals.lifeOf(pid));
  await untilZombie(lab, pid);
  return life;
}

async function zombieLedIn(lab: Lab): Promise<LeftGroup> {
  const written = await firstLine(spawnIn(lab, { argv: ["perl", "-e", ZOMBIE_LED], isDetached: false }));
  const [pgid = 0, member = 0] = written.split(" ").map(Number);
  const watching = memberIn(lab, member);
  await untilZombie(lab, pgid);
  return { pgid, member: watching };
}

async function reapedLedIn(lab: Lab): Promise<LeftGroup> {
  const shell = spawnIn(lab, { argv: ["sh", "-c", REAPED_LED], isDetached: true });
  const watching = memberIn(lab, Number(await firstLine(shell)));
  await shell.exited;
  return { pgid: shell.pid, member: watching };
}

/** Sudo's pid, once its command has written that it runs. The two lines come in either order, among sudo's own. */
function startedPid(lines: readonly string[]): number | undefined {
  const pid = lines.map((line) => SUDO_PID.exec(line)?.groups?.pid).find((digits) => digits !== undefined);
  if (pid === undefined || !lines.includes(STARTED)) {
    return undefined;
  }
  return Number(pid);
}

/** A sudo that does not run its command in time is ended, and is an error. */
async function runAsAnotherLedIn(lab: Lab): Promise<LeftGroup> {
  const shell = spawnIn(lab, { argv: ["sh", "-c", RUN_AS_ANOTHER_LED], isDetached: true });
  const written = await Promise.race([
    linesUntil(shell, (lines) => startedPid(lines) !== undefined),
    Bun.sleep(SETTLE_MS).then((): readonly string[] => []),
  ]);
  await shell.exited;
  const pid = startedPid(written);
  if (pid === undefined) {
    lab.signals.signalGroup({ pgid: shell.pid, leader: { kind: "child", isReaped: true } }, "SIGKILL");
    throw new Error("sudo never ran its command");
  }
  return { pgid: shell.pid, member: memberIn(lab, pid) };
}

/** Ends every member by its life, then every child; a member already ended is sent nothing. */
async function endLab(lab: Lab): Promise<void> {
  for (const member of lab.members) {
    lab.signals.signal(member, "SIGKILL");
  }
  for (const child of lab.owned) {
    child.kill("SIGKILL");
  }
  await Promise.all(lab.owned.map((child) => child.exited));
}

/** The running kernel's world over `facts`; everything it starts is ended by `end`. */
export function createRealSignalWorld(
  facts: Pick<ProcessFacts, "fact" | "identity" | "inGroup" | "isExitedUnreaped">,
): SignalWorld {
  const lab: Lab = { signals: createProcessSignals({ facts }), facts, owned: [], members: [] };
  return {
    signals: lab.signals,
    running: (): Promise<SignalChild> => runningIn(lab),
    reaped: (): Promise<number> => reapedIn(lab),
    zombie: (): Promise<ExactProcess> => zombieIn(lab),
    zombieLed: (): Promise<LeftGroup> => zombieLedIn(lab),
    reapedLed: (): Promise<LeftGroup> => reapedLedIn(lab),
    canRunAsAnother: canSudoHere(),
    runAsAnotherLed: (): Promise<LeftGroup> => runAsAnotherLedIn(lab),
    foreign: (): ExactProcess => {
      const { pid, start } = known(facts.identity(INIT_PID));
      return { pid, start };
    },
    end: (): Promise<void> => endLab(lab),
  };
}
