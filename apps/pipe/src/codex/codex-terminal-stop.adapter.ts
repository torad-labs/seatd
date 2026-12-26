import type { ProcessFacts } from "@seatd/host/process-facts.port";
import type { ExactProcess, ProcessSignals } from "@seatd/host/process-signals.port";
import { descendantsOf } from "@seatd/host/process-tree";
import type { TerminalEnd } from "./codex-running.types.ts";

/*
 * Ends a command Codex runs in the background, and says it ended only once its processes are seen gone. Codex's own
 * word is not enough: codex-cli 0.170.0 answers `terminated: true` once it has killed the process it started, which
 * for a sandboxed command is only the sandbox's outer wrapper, and the command goes on under no parent of Codex's.
 *
 * Codex names no process id, so the command's processes are found by what its request does: every process below Codex
 * is read first, and the one child of Codex that is gone after the request is the command's, with all that was below
 * it. What is left of those is ended here. If two children went at once, whose the rest are cannot be told, and
 * nothing is signalled; so commands asked to end together are ended one after another.
 */

const WAIT_MS = 2000;
const POLL_MS = 50;
const BUDGET = { processes: 4096 };
/** What Codex itself sends the process it started. */
const END_SIGNAL = "SIGKILL";

type Terminate = () => Promise<boolean | undefined>;

interface Host {
  readonly facts: ProcessFacts;
  readonly signals: ProcessSignals;
}

/** A child of Codex, and every process below it when it was read. */
interface Family {
  readonly child: ExactProcess;
  readonly below: Lives;
}

/** Processes that can be signalled, and whether there are others that cannot be told. */
interface Lives {
  readonly members: readonly ExactProcess[];
  readonly isUnseen: boolean;
}

function livesOf({ signals }: Host, pids: readonly number[]): Lives {
  const lives = pids.map((pid) => signals.lifeOf(pid));
  return {
    members: lives.flatMap((life) => {
      if (life.kind !== "known") {
        return [];
      }
      return [life.value];
    }),
    isUnseen: lives.some(({ kind }) => kind === "unreadable"),
  };
}

/** Everything `root` started, by the child it is below; nothing when the host would not say. */
function familiesOf(host: Host, root: number): Family[] | undefined {
  const children = host.facts.children(root);
  if (children.kind !== "known") {
    return undefined;
  }
  const families: Family[] = [];
  const { members, isUnseen } = livesOf(host, children.value);
  if (isUnseen) {
    return undefined;
  }
  for (const child of members) {
    const below = descendantsOf(host.facts, { root: child.pid, budget: BUDGET });
    if (below.kind === "unreadable") {
      return undefined;
    }
    if (below.kind === "known") {
      families.push({ child, below: livesOf(host, below.value) });
    }
  }
  return families;
}

const UNSEEN: Lives = { members: [], isUnseen: true };

/** What `member` has started; unseen when it ended meanwhile, so its number, and those below, may be another's. */
function startedBy(host: Host, member: ExactProcess): Lives {
  const children = host.facts.children(member.pid);
  if (children.kind !== "known") {
    return UNSEEN;
  }
  const lives = livesOf(host, children.value);
  if (host.signals.presenceOf(member) === "gone") {
    return UNSEEN;
  }
  return lives;
}

/** Signals what still runs of `members`, with what it started since; answers all of them that are not gone yet. */
function endLeft(host: Host, { members, isUnseen }: Lives): Lives {
  const left = members.filter((member) => host.signals.presenceOf(member) !== "gone");
  const started = left.map((member) => startedBy(host, member));
  const all = [
    ...new Map([...left, ...started.flatMap((lives) => lives.members)].map((member) => [member.pid, member])),
  ].map(([, member]) => member);
  for (const member of all) {
    host.signals.signal(member, END_SIGNAL);
  }
  return { members: all, isUnseen: isUnseen || started.some((lives) => lives.isUnseen) };
}

/** Asks `read` until it answers something or the wait is over. */
async function awaited<T>(read: () => T | undefined, until: number): Promise<T | undefined> {
  const value = read();
  if (value !== undefined || performance.now() >= until) {
    return value;
  }
  await Bun.sleep(POLL_MS);
  return await awaited(read, until);
}

/**
 * `terminate` is Codex's own request, and answers whether Codex says it ended the command, or nothing when Codex went
 * without a word on it.
 */
async function endTerminal(host: Host, root: number, terminate: Terminate): Promise<TerminalEnd> {
  const before = familiesOf(host, root);
  const isEnded = await terminate();
  if (isEnded === false) {
    return "refused";
  }
  if (isEnded === undefined || before === undefined) {
    return "unseen";
  }
  const until = performance.now() + WAIT_MS;
  const goneOf = (): Family[] => before.filter(({ child }) => host.signals.presenceOf(child) === "gone");
  await awaited(() => goneOf().length > 0 || undefined, until);
  // Another child that ends at the same moment may be seen gone a little later.
  await Bun.sleep(POLL_MS);
  const [family, another] = goneOf();
  if (family === undefined || another !== undefined) {
    return "unseen";
  }
  let left = family.below;
  const isOver = await awaited(() => {
    left = endLeft(host, left);
    return left.members.length === 0 || undefined;
  }, until);
  if (isOver !== true) {
    return "running";
  }
  if (left.isUnseen) {
    return "unseen";
  }
  return "ended";
}

/** Ends the commands of the Codex `root`, each once the one asked for before it is done with. */
function createTerminalEnder(host: Host, root: number): (terminate: Terminate) => Promise<TerminalEnd> {
  let last: Promise<unknown> = Promise.resolve();
  return (terminate: Terminate): Promise<TerminalEnd> => {
    const end = last.then(() => endTerminal(host, root, terminate));
    last = Promise.allSettled([end]);
    return end;
  };
}

export { createTerminalEnder };
