import {
  hasNativeAbi,
  type InputInterest,
  inputInterest,
  interestedFd,
} from "@seatd/host/linux/terminal-syscall.policy";
import type { ProcessFact, ProcessFacts } from "@seatd/host/process-facts.port";
import type { LaunchedProcess, TerminalWatch } from "#features/terminals/terminal-evidence.port.ts";
import type { TerminalWaitObservation } from "#features/terminals/terminal-wait.port.ts";
import {
  allocationIsCurrent,
  type BoundedAllocation,
  type TerminalAllocation,
} from "./terminal-allocation.adapter.ts";
import { samePeer, terminalPeerLoadFailure } from "./terminal-peer.adapter.ts";

const BUDGET_MS = 100;
const ELF_HEADER_BYTES = 64;
/** `syscall` and `wchan` are one short line each; nothing past this is read. */
const MAX_PROC_BYTES = 4096;

function describeError(error: unknown): string {
  if (error instanceof Error) {
    if ("code" in error && typeof error.code === "string") {
      return `${error.code}: ${error.message}`;
    }
    return error.message;
  }
  return String(error);
}

function unknownWait(reason: string): TerminalWaitObservation {
  return { sampledAt: Date.now(), hasTerminalInputWait: false, cpuTicks: null, reason };
}

interface WaitDeps {
  readonly process: LaunchedProcess;
  readonly facts: ProcessFacts;
  /** The leader's start as it was read at its launch. */
  readonly original: string | undefined;
  readonly allocation: Promise<BoundedAllocation<TerminalAllocation>>;
}

/** What the proof compares of the leader between its two reads. */
interface LeaderSample {
  readonly fact: ProcessFact;
  readonly threads: number;
}

/** Bounded proc reads: no application buffers or unrelated address ranges are exposed. */
function procText(pid: number, name: "syscall" | "wchan"): Promise<string> {
  return Bun.file(`/proc/${pid}/${name}`).slice(0, MAX_PROC_BYTES).text();
}

function leaderSample(facts: ProcessFacts, pid: number): LeaderSample | undefined {
  const fact = facts.fact(pid);
  const threads = facts.threads(pid);
  if (fact.kind !== "known" || threads.kind !== "known") {
    return undefined;
  }
  return { fact: fact.value, threads: threads.value.length };
}

function sameLeaderSample(left: LeaderSample, right: LeaderSample): boolean {
  return (
    left.fact.start === right.fact.start &&
    left.fact.cpuTicks === right.fact.cpuTicks &&
    left.fact.terminal === right.fact.terminal &&
    left.fact.parent === right.fact.parent &&
    left.threads === right.threads &&
    left.fact.run === right.fact.run
  );
}

function interestMemory(pid: number, interest: InputInterest): Promise<Uint8Array> {
  const range = interest.memory;
  if (range === undefined) {
    return Promise.resolve(new Uint8Array());
  }
  return Bun.file(`/proc/${pid}/mem`)
    .slice(range.pointer, range.pointer + range.length)
    .bytes();
}

async function descriptorMatches(pid: number, fd: number, allocation: TerminalAllocation): Promise<boolean> {
  const stat = await Bun.file(`/proc/${pid}/fd/${fd}`).stat();
  return stat.isCharacterDevice() && samePeer(stat, allocation.peer);
}

async function sample(deps: WaitDeps, identity: string): Promise<TerminalWaitObservation> {
  const started = performance.now();
  const allocationOutcome = await deps.allocation;
  if (allocationOutcome.kind === "error") {
    return unknownWait(`PTY allocation observation failed: ${allocationOutcome.reason}`);
  }
  if (allocationOutcome.kind === "timeout") {
    return unknownWait("PTY allocation observation exceeded its budget.");
  }
  const allocation = allocationOutcome.value;
  if (allocation === undefined) {
    const peerFailure = terminalPeerLoadFailure();
    if (peerFailure !== undefined) {
      return unknownWait(`Terminal peer probe unavailable: ${peerFailure}`);
    }
  }
  const { pid } = deps.process;
  const before = leaderSample(deps.facts, pid);
  if (
    !deps.process.isLive() ||
    deps.original === undefined ||
    allocation === undefined ||
    before === undefined ||
    identity !== deps.original ||
    before.fact.start !== identity ||
    before.fact.parent !== process.pid ||
    before.threads !== 1 ||
    before.fact.run !== "sleeping" ||
    before.fact.terminal !== allocation.peer.rdev
  ) {
    return unknownWait("The live process identity or owned PTY could not be established.");
  }
  const [header, syscall, channel] = await Promise.all([
    Bun.file(`/proc/${pid}/exe`).slice(0, ELF_HEADER_BYTES).bytes(),
    procText(pid, "syscall"),
    procText(pid, "wchan"),
  ]);
  let interest: InputInterest | undefined;
  if (hasNativeAbi(header, process.arch)) {
    interest = inputInterest(syscall, { channel: channel.trim(), arch: process.arch });
  }
  if (interest === undefined || performance.now() - started > BUDGET_MS) {
    return unknownWait("No supported exclusive terminal input wait was observable.");
  }
  return confirm(deps, { allocation, before, syscall, channel, interest, started });
}

async function confirm(
  deps: WaitDeps,
  observation: {
    readonly allocation: TerminalAllocation;
    readonly before: LeaderSample;
    readonly syscall: string;
    readonly channel: string;
    readonly interest: InputInterest;
    readonly started: number;
  },
): Promise<TerminalWaitObservation> {
  const { allocation, before, interest, started } = observation;
  const { pid } = deps.process;
  const memory = await interestMemory(pid, interest);
  const fd = interestedFd(interest, memory);
  if (
    fd === undefined ||
    !(await descriptorMatches(pid, fd, allocation)) ||
    !(await allocationIsCurrent(allocation))
  ) {
    return unknownWait("The input interest does not identify the holder's owned PTY.");
  }
  const after = leaderSample(deps.facts, pid);
  const [syscall, channel, afterMemory] = await Promise.all([
    procText(pid, "syscall"),
    procText(pid, "wchan"),
    interestMemory(pid, interest),
  ]);
  if (
    after === undefined ||
    !sameLeaderSample(before, after) ||
    syscall !== observation.syscall ||
    channel !== observation.channel ||
    !memory.every((byte: number, index: number) => byte === afterMemory[index]) ||
    afterMemory.length !== memory.length ||
    !(await descriptorMatches(pid, fd, allocation)) ||
    !(await allocationIsCurrent(allocation)) ||
    !deps.process.isLive() ||
    performance.now() - started > BUDGET_MS
  ) {
    return unknownWait("The process, input interest or owned PTY changed during observation.");
  }
  return {
    sampledAt: Date.now(),
    hasTerminalInputWait: true,
    cpuTicks: after.fact.cpuTicks,
    reason: "The holder observed an exclusive input wait on its owned PTY.",
  };
}

/** One bounded OS observation in flight per terminal, even when its caller's deadline expires. */
export function createTerminalWait(deps: WaitDeps): Omit<TerminalWatch, "close"> {
  let generation = 0;
  let pending: Promise<TerminalWaitObservation> | undefined;
  let pendingIdentity: string | undefined;
  return {
    invalidate: (): void => {
      generation += 1;
    },
    observe: (identity: string): Promise<TerminalWaitObservation> => {
      if (pending !== undefined) {
        if (pendingIdentity === identity) {
          return pending;
        }
        return Promise.resolve(unknownWait("Another process identity is being observed."));
      }
      const version = generation;
      pendingIdentity = identity;
      const work = sample(deps, identity).catch(
        (error: unknown): TerminalWaitObservation =>
          unknownWait(`The holder cannot read the kernel wait evidence: ${describeError(error)}`),
      );
      let timer: ReturnType<typeof setTimeout> | undefined;
      const checked = work
        .then((answer: TerminalWaitObservation): TerminalWaitObservation => {
          if (version === generation) {
            return answer;
          }
          return unknownWait("Terminal activity changed during observation.");
        })
        .finally((): void => {
          clearTimeout(timer);
          pending = undefined;
          pendingIdentity = undefined;
        });
      const deadline = new Promise<TerminalWaitObservation>((resolve) => {
        timer = setTimeout(
          () => resolve(unknownWait("The holder wait observation exceeded its budget.")),
          BUDGET_MS,
        );
      });
      pending = Promise.race([checked, deadline]);
      return pending;
    },
  };
}
