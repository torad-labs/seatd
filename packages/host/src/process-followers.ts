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

/** What following asks of the host beyond its process facts. */
interface FollowedHost {
  workDirOf(pid: number): string | undefined;
  /**
   * For a host that tells only of processes it was asked about. It is called for each one before its command is read,
   * so that whatever it becomes after that is told.
   */
  ask?(pid: number): void;
  /**
   * For a host that tells of each thread's end: whether any thread of `pid` still runs, as one can after the first
   * has ended, when the process reads as absent.
   */
  hasRunningThread?(pid: number): boolean;
}

/** How a process or a thread ended; both null where the host does not say. */
interface Ending {
  readonly code: number | null;
  readonly signal: number | null;
}

interface Member {
  readonly followers: Set<Hear>;
  /** Which life of the pid this is, where the host said. */
  readonly start: ProcessStart | undefined;
  /** Its first thread has ended, so it ends with the last of the others. */
  hasLostFirst: boolean;
}

function tell(followers: Iterable<Hear>, event: ProcessEvent): void {
  for (const hear of followers) {
    hear(event);
  }
}

class ProcessFollowers {
  readonly #facts: ProcessFacts;
  readonly #host: FollowedHost;
  readonly #members = new Map<number, Member>();

  constructor(facts: ProcessFacts, host: FollowedHost) {
    this.#facts = facts;
    this.#host = host;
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
    return { command: fact.value.command, workDir: this.#host.workDirOf(pid) ?? null };
  }

  /** The followers of `pid` that are added, which it did not have. */
  #join(pid: number, followers: Iterable<Hear>): readonly Hear[] {
    let member = this.#members.get(pid);
    if (member === undefined) {
      this.#host.ask?.(pid);
      member = { followers: new Set(), start: this.#startOf(pid), hasLostFirst: false };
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
      // Whichever thread becomes the new program is its first.
      member.hasLostFirst = false;
      tell(member.followers, { kind: "replaced", pid, ...this.#described(pid) });
    }
  }

  /** Whether the life of `pid` that is followed goes on; unknown where the host does not let it be read. */
  #lifeOf(pid: number, { start }: Member): "running" | "over" | "unknown" {
    const now = this.#facts.identity(pid);
    if (now.kind === "unreadable") {
      return "unknown";
    }
    const isRunning =
      (now.kind === "known" && (start === undefined || now.value.start === start)) ||
      (now.kind === "absent" && this.#host.hasRunningThread?.(pid) === true);
    if (isRunning) {
      return "running";
    }
    return "over";
  }

  /** A thread of `pid` ended, its first or another. The process is told of as gone once none of them runs. */
  threadEnded(pid: number, { isFirst, how }: { readonly isFirst: boolean; readonly how: Ending }): void {
    const member = this.#members.get(pid);
    if (member === undefined) {
      return;
    }
    member.hasLostFirst ||= isFirst;
    if (member.hasLostFirst && this.#lifeOf(pid, member) !== "running") {
      this.exited(pid, how);
    }
  }

  exited(pid: number, how: Ending): void {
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
    for (const [pid, member] of this.#members) {
      if (this.#lifeOf(pid, member) === "over") {
        this.exited(pid, { code: null, signal: null });
      }
    }
    for (const pid of this.pids) {
      this.scan(pid);
    }
  }
}

export { ProcessFollowers };
