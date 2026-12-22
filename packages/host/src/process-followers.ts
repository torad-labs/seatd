import type { Following, ProcessEvent } from "./process-events.port.ts";
import type { ProcessFacts } from "./process-facts.port.ts";
import type { ProcessStart } from "./process-start.ts";
import { descendantsOf } from "./process-tree.ts";

/*
 * Who follows which processes, written once for every platform's events: a process belongs to whoever follows the one
 * that started it, for as long as it lives and wherever it is moved to when that parent ends.
 */

/** More than this below one root at once is no seat's tree, and is not read. */
const MAX_PROCESSES = 4096;

type Hear = (event: ProcessEvent) => void;

interface Member {
  readonly followers: Set<Hear>;
  /** Which life of the pid this is, where the host said. */
  readonly start: ProcessStart | undefined;
}

function tell(followers: Iterable<Hear>, event: ProcessEvent): void {
  for (const hear of followers) {
    hear(event);
  }
}

class ProcessFollowers {
  readonly #facts: ProcessFacts;
  readonly #workDirOf: (pid: number) => string | undefined;
  readonly #ask: (pid: number) => void;
  readonly #members = new Map<number, Member>();

  /**
   * `ask` is for a host that tells only of processes it was asked about. It is called for each one before anything is
   * read of it, so that whatever it does after it was read is told.
   */
  constructor(
    facts: ProcessFacts,
    workDirOf: (pid: number) => string | undefined,
    ask: (pid: number) => void = (): void => undefined,
  ) {
    this.#facts = facts;
    this.#workDirOf = workDirOf;
    this.#ask = ask;
  }

  #startOf(pid: number): ProcessStart | undefined {
    const read = this.#facts.identity(pid);
    if (read.kind === "known") {
      return read.value.start;
    }
    return undefined;
  }

  #described(pid: number): { readonly command: string | null; readonly workDir: string | null } {
    const fact = this.#facts.fact(pid);
    if (fact.kind !== "known") {
      return { command: null, workDir: null };
    }
    return { command: fact.value.command, workDir: this.#workDirOf(pid) ?? null };
  }

  /** The followers of `pid` that are added, which it did not have. */
  #join(pid: number, followers: Iterable<Hear>): readonly Hear[] {
    let member = this.#members.get(pid);
    if (member === undefined) {
      this.#ask(pid);
      member = { followers: new Set(), start: this.#startOf(pid) };
      this.#members.set(pid, member);
    }
    const { followers: known } = member;
    const added = [...followers].filter((hear) => !known.has(hear));
    for (const hear of added) {
      known.add(hear);
    }
    return added;
  }

  get pids(): readonly number[] {
    return [...this.#members.keys()];
  }

  follow(root: number, hear: Hear): Following {
    this.#join(root, [hear]);
    const isWhole = this.scan(root);
    const stop = (): void => {
      for (const [pid, { followers }] of this.#members) {
        followers.delete(hear);
        if (followers.size === 0) {
          this.#members.delete(pid);
        }
      }
    };
    return { isWhole, stop };
  }

  started(parent: number, pid: number): void {
    const followers = this.#members.get(parent)?.followers;
    if (followers === undefined) {
      return;
    }
    const added = this.#join(pid, followers);
    if (added.length > 0) {
      tell(added, { kind: "started", pid, parent, ...this.#described(pid) });
    }
  }

  replaced(pid: number): void {
    const member = this.#members.get(pid);
    if (member !== undefined) {
      tell(member.followers, { kind: "replaced", pid, ...this.#described(pid) });
    }
  }

  exited(pid: number, how: { readonly code: number | null; readonly signal: number | null }): void {
    const member = this.#members.get(pid);
    if (member !== undefined) {
      this.#members.delete(pid);
      tell(member.followers, { kind: "exited", pid, ...how });
    }
  }

  /** Looks for what is below `pid` now, for whoever follows it. False when that could not be read. */
  scan(pid: number): boolean {
    const below = descendantsOf(this.#facts, { root: pid, budget: { processes: MAX_PROCESSES } });
    if (below.kind !== "known") {
      return below.kind !== "unreadable";
    }
    let isWhole = true;
    // A parent comes before its children, so each has its followers by the time its children need them.
    for (const next of below.value) {
      const identity = this.#facts.identity(next);
      isWhole &&= identity.kind !== "unreadable";
      if (next !== pid && identity.kind === "known") {
        this.started(identity.value.parent, next);
      }
    }
    return isWhole;
  }

  /** After events were lost: who is gone is told of as gone, and who is new as started. */
  rescan(): void {
    for (const [pid, { start }] of this.#members) {
      const now = this.#facts.identity(pid);
      if (
        now.kind === "absent" ||
        (now.kind === "known" && start !== undefined && now.value.start !== start)
      ) {
        this.exited(pid, { code: null, signal: null });
      }
    }
    for (const pid of this.pids) {
      this.scan(pid);
    }
  }
}

export { ProcessFollowers };
