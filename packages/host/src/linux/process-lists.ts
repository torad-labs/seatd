import { readdirSync, statSync } from "node:fs";
import { type ProcessFact, type Read, unreadable } from "../process-facts.port.ts";
import { codeOf } from "../thrown-error.ts";
import {
  boundedRead,
  failedRead,
  identityOf,
  isIgnorableProcError,
  POSITIVE_ID,
  type ProcRoot,
} from "./proc-root.ts";
import { factOf } from "./stat-line.ts";

/*
 * Linux's lists of processes, each read from every entry of /proc (proc(5)): by terminal, by user, and by group. Every
 * user's stat line is readable, so a list by group sees each process of the group whoever it runs as, unless /proc
 * hides other users' processes (mounted `hidepid=2`, or a unit's `ProtectProc=invisible`).
 */

/** The process every pid namespace's table lists, whoever runs it, unless the table hides other users' processes. */
const FIRST_PID = 1;

/** Every pid the process table lists, in order, or why it cannot be listed. */
function pidsOf(proc: ProcRoot): Read<readonly number[]> {
  let entries: string[];
  try {
    entries = readdirSync(proc.root);
  } catch (error) {
    return unreadable(`${proc.root} cannot be listed: ${codeOf(error) ?? String(error)}`);
  }
  if (proc.identity === undefined || identityOf(proc.root) !== proc.identity) {
    return unreadable(`${proc.root} is no longer the process table it was`);
  }
  const pids = entries.filter((entry) => POSITIVE_ID.test(entry)).map(Number);
  return { kind: "known", value: pids.sort((left, right) => left - right) };
}

/** The listed pids whose own entry passes `isListed`; one that ended while the table was read is left out. */
export function listed(proc: ProcRoot, isListed: (pid: number) => boolean): Read<readonly number[]> {
  const pids = pidsOf(proc);
  if (pids.kind !== "known") {
    return pids;
  }
  return { kind: "known", value: pids.value.filter(isListed) };
}

/** `pid`'s fact, from its stat line. */
export function factAt(proc: ProcRoot, pid: number): Read<ProcessFact> {
  const path = `${proc.root}/${pid}/stat`;
  let line: string;
  try {
    line = boundedRead(path);
  } catch (error) {
    return failedRead(error, { proc, path });
  }
  return factOf(pid, line);
}

/** Whether `pid` lives on the terminal `device`, by its stat line. */
export function isOnTerminal(
  proc: ProcRoot,
  request: { readonly pid: number; readonly device: number },
): boolean {
  try {
    const fact = factOf(request.pid, boundedRead(`${proc.root}/${request.pid}/stat`));
    return fact.kind === "known" && fact.value.terminal === request.device;
  } catch (error) {
    if (isIgnorableProcError(error)) {
      return false;
    }
    throw error;
  }
}

/** Whether `pid` runs as `user`, by the owner of its /proc entry, which is the process's effective user. */
export function isOfUser(proc: ProcRoot, request: { readonly pid: number; readonly user: number }): boolean {
  try {
    return statSync(`${proc.root}/${request.pid}`).uid === request.user;
  } catch (error) {
    if (isIgnorableProcError(error)) {
      return false;
    }
    throw error;
  }
}

/**
 * Every live process in group `pgid`, of any user, by each process's stat line. One that ended while the table was
 * read is left out; one whose line cannot be read makes the list unreadable, as it may be in the group. So does a table
 * that does not list pid 1: it hides other users' processes, and a group of root's alone (sudo's) would read as empty.
 */
export function groupMembersOf(proc: ProcRoot, pgid: number): Read<readonly number[]> {
  const pids = pidsOf(proc);
  if (pids.kind !== "known") {
    return pids;
  }
  if (!pids.value.includes(FIRST_PID)) {
    return unreadable(`${proc.root} hides other users' processes, so a group's members cannot all be seen`);
  }
  const members: number[] = [];
  for (const pid of pids.value) {
    const fact = factAt(proc, pid);
    if (fact.kind === "unreadable") {
      return fact;
    }
    if (fact.kind === "known" && fact.value.group === pgid) {
      members.push(pid);
    }
  }
  return { kind: "known", value: members };
}
