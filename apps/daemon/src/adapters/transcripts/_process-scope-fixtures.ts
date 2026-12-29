import { ofThisPlatform } from "@seatd/host/_platform-tests";
import {
  type ContainmentMembershipMemory,
  createContainmentMembershipMemory,
} from "@seatd/host/containment-membership.memory";
import type { ContainmentMembership } from "@seatd/host/containment-membership.port";
import { createDarwinProcessFacts } from "@seatd/host/darwin/process-facts.adapter";
import { createCgroupMembership } from "@seatd/host/linux/cgroup-membership.adapter";
import { createLinuxProcessFacts } from "@seatd/host/linux/process-facts.adapter";
import type {
  OpenFiles,
  ProcessFact,
  ProcessFacts,
  ProcessIdentity,
  Read,
} from "@seatd/host/process-facts.port";
import { parseProcessStart } from "@seatd/host/process-start";
import { createSessionMembership } from "@seatd/host/session-membership";
import type { TranscriptLayout } from "#features/harnesses/harness.types.ts";
import { createProcessObserver, type ProcessObserver } from "./process-observation.adapter.ts";
import type { SeatProcess } from "./transcript-locator.adapter.ts";

/** The form Claude Code records its start in on each platform (default-profiles.json's procStartForms). */
const CLAUDE_START_FORM = { linux: "start", darwin: "utc-ctime-seconds" } as const;

/*
 * Real processes read through the host's own facts, with a seat's scope scripted in a memory containment: the scope is
 * the one thing a test cannot make without a user manager, and the processes, their descriptors and their environments
 * stay the kernel's. A test that needs a process to read differently alters the facts at that edge.
 */

/** The reads a test can make the host refuse for one process. */
type Refusable = "fact" | "environment" | "openFiles";

/** The host's facts with the answers a test changed. */
interface AlteredFacts extends ProcessFacts {
  /**
   * From now on, or once its fact or identity has been read `afterReads` more times, `pid` reads with another start,
   * as a process that reused its pid would.
   */
  restart(pid: number, options?: { readonly afterReads?: number }): void;
  /**
   * Once `pid`'s environment has been read once more, it reads as `environment`, as a process that then became another
   * program would: its start stays. With `forReads`, it reads as its own again after that many.
   */
  becomeAfterRead(
    pid: number,
    environment: Readonly<Record<string, string>>,
    options?: { readonly forReads?: number },
  ): void;
  /** How many times `pid`'s fact or identity has been read. */
  readsOf(pid: number): number;
  /** From now on this read of `pid` is unreadable, as a hidden or racing entry is; `fact` refuses its identity too. */
  refuse(pid: number, read: Refusable): void;
}

interface ScopeFixture {
  readonly observer: ProcessObserver;
  readonly scope: string;
  readonly facts: AlteredFacts;
  readonly membership: ContainmentMembershipMemory;
  /** Makes the scope hold exactly these processes. */
  setMembers(pids: readonly number[]): void;
}

/** A start other than `fact`'s own, so the pid reads as another life. */
function anotherStart<Life extends ProcessIdentity>(fact: Life): Life {
  const start = parseProcessStart(String(BigInt(fact.start) + 1n));
  if (start === undefined) {
    throw new Error(`no start follows ${fact.start}`);
  }
  return { ...fact, start };
}

interface NextProgram {
  readonly environment: Readonly<Record<string, string>>;
  /** How many reads answer it, once the process's own environment has been read. */
  readonly forReads: number;
  /** The reads made since the process was to become this program. */
  reads: number;
}

/** The host's environment reads, but for a process a test makes another program once its own has been read. */
function changingEnvironments(facts: ProcessFacts): Pick<AlteredFacts, "becomeAfterRead"> & {
  read: ProcessFacts["environment"];
} {
  const becoming = new Map<number, NextProgram>();
  return {
    read: (pid: number, names: readonly string[]): Read<ReadonlyMap<string, string | undefined>> => {
      const next = becoming.get(pid);
      if (next === undefined) {
        return facts.environment(pid, names);
      }
      next.reads += 1;
      if (next.reads === 1 || next.reads > next.forReads + 1) {
        return facts.environment(pid, names);
      }
      return { kind: "known", value: new Map(names.map((name) => [name, next.environment[name]])) };
    },
    becomeAfterRead: (
      pid: number,
      environment: Readonly<Record<string, string>>,
      options: { readonly forReads?: number } = {},
    ): void => {
      becoming.set(pid, { environment, forReads: options.forReads ?? Number.POSITIVE_INFINITY, reads: 0 });
    },
  };
}

function alteredFacts(facts: ProcessFacts): AlteredFacts {
  /** For each restarted pid, the count of reads of its fact after which it reads restarted. */
  const restarted = new Map<number, number>();
  const reads = new Map<number, number>();
  const readsOf = (pid: number): number => reads.get(pid) ?? 0;
  const refused = new Map<number, Set<Refusable>>();
  const environments = changingEnvironments(facts);
  const isRefused = (pid: number, read: Refusable): boolean => refused.get(pid)?.has(read) === true;
  const refusal: Read<never> = { kind: "unreadable", reason: "the test refused this read" };
  /** A read of `pid`'s fact or identity, counted, refused, and restarted alike, as both are one process's life. */
  const lifeOf = <Life extends ProcessIdentity>(pid: number, read: Read<Life>): Read<Life> => {
    reads.set(pid, readsOf(pid) + 1);
    if (isRefused(pid, "fact")) {
      return refusal;
    }
    const from = restarted.get(pid);
    if (read.kind !== "known" || from === undefined || readsOf(pid) <= from) {
      return read;
    }
    return { kind: "known", value: anotherStart(read.value) };
  };
  return {
    ...facts,
    fact: (pid: number): Read<ProcessFact> => lifeOf(pid, facts.fact(pid)),
    identity: (pid: number): Read<ProcessIdentity> => lifeOf(pid, facts.identity(pid)),
    openFiles: (pid: number, limit: number): Read<OpenFiles> => {
      if (isRefused(pid, "openFiles")) {
        return refusal;
      }
      return facts.openFiles(pid, limit);
    },
    environment: (pid: number, names: readonly string[]): Read<ReadonlyMap<string, string | undefined>> => {
      if (isRefused(pid, "environment")) {
        return refusal;
      }
      return environments.read(pid, names);
    },
    restart: (pid: number, options: { readonly afterReads?: number } = {}): void => {
      restarted.set(pid, readsOf(pid) + (options.afterReads ?? 0));
    },
    becomeAfterRead: environments.becomeAfterRead,
    readsOf,
    refuse: (pid: number, read: Refusable): void => {
      refused.set(pid, new Set([...(refused.get(pid) ?? []), read]));
    },
  };
}

/** The variable that moves a Claude Code process's config folder. */
export const CONFIG_KEY = "CLAUDE_CONFIG_DIR";

/** Where the claude profile keeps its records and transcripts, as the daemon's default profile names them. */
export const CLAUDE_LAYOUT: TranscriptLayout = {
  format: "processRecords",
  recordsDir: `\${${CONFIG_KEY}:-~/.claude}/sessions`,
  projectsDir: `\${${CONFIG_KEY}:-~/.claude}/projects`,
  pidField: "pid",
  procStartField: "procStart",
  // As the shipped Claude profile: Linux's start ticks, or macOS's UTC ctime of its second.
  procStartForms: ["start", "utc-ctime-seconds"],
};

/** The host's own process reads, its platform's adapter, made when a test asks and never when a file loads. */
export function hostFacts(): ProcessFacts {
  return ofThisPlatform({ linux: createLinuxProcessFacts, darwin: createDarwinProcessFacts })();
}

/**
 * `pid`'s start as Claude Code records it in its session record on this host, through the host's facts: /proc's start
 * ticks on Linux, the start's second as UTC ctime on macOS. Empty for a process that is gone.
 */
export function claudeRecordedStartOf(pid: number): string {
  const facts = hostFacts();
  const fact = facts.fact(pid);
  if (fact.kind !== "known") {
    return "";
  }
  return facts.startAs(fact.value.start, ofThisPlatform(CLAUDE_START_FORM)) ?? "";
}

/** `pid`'s children, as the host's facts list them. */
export function childrenOf(pid: number): readonly number[] {
  const read = hostFacts().children(pid);
  if (read.kind !== "known") {
    return [];
  }
  return read.value;
}

/** The host's own facts, which a test can make read differently for a process it names. */
export function alterableFacts(): AlteredFacts {
  return alteredFacts(hostFacts());
}

/**
 * The host's own observer over its own reads: real processes in no scripted scope, as the daemon reads them, with the
 * platform's membership (Linux's cgroups, macOS's session evidence).
 */
export function hostObserver(): ProcessObserver {
  const facts = hostFacts();
  const membership = ofThisPlatform({
    linux: (): ContainmentMembership => createCgroupMembership(),
    darwin: (): ContainmentMembership => createSessionMembership({ facts }),
  })();
  return createProcessObserver({ facts, membership });
}

/**
 * A seat scope holding these real processes, scripted in a memory containment, with an observer over the host's facts.
 * Given another fixture's `membership`, the scope joins it, so one observer sees both scopes.
 */
export function processScopeFixture(
  members: readonly SeatProcess[],
  options: { readonly scope?: string; readonly membership?: ContainmentMembershipMemory } = {},
): ScopeFixture {
  const scope = options.scope ?? "seatd-spawn-test-unique123.scope";
  const membership = options.membership ?? createContainmentMembershipMemory();
  const facts = alterableFacts();
  const setMembers = (pids: readonly number[]): void => membership.place(scope, pids);
  setMembers(members.map((member) => member.pid));
  return { observer: createProcessObserver({ facts, membership }), scope, facts, membership, setMembers };
}
