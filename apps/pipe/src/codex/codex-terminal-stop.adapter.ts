import type { ProcessFacts } from "@seatd/host/process-facts.port";
import type { ExactProcess, ProcessSignals } from "@seatd/host/process-signals.port";
import { descendantsOf } from "@seatd/host/process-tree";
import type { TerminalEnd } from "./codex.types.ts";

/*
 * Ends a command Codex runs in the background, and says it ended only once its processes are seen gone. Codex's own
 * word is not enough: codex-cli 0.170.0 answers `terminated: true` once it has killed the process it started, which
 * for a sandboxed command is only the sandbox's outer wrapper, and the command goes on under no parent of Codex's.
 *
 * Codex names no process id, so the command's processes are found by what its request does: every process below Codex
 * is read first, and the one child of Codex that is gone after the request is the command's, with all that was below
 * it. What is left of those is ended here. If two children went at once, whose the rest are cannot be told, and
 * nothing is signalled.
 */

const WAIT_MS = 2000;
const POLL_MS = 50;
const BUDGET = { processes: 4096 };
/** What Codex itself sends the process it started. */
const END_SIGNAL = "SIGKILL";

interface Host {
  readonly facts: ProcessFacts;
  readonly signals: ProcessSignals;
}

/** A child of Codex, and every process below it when it was read. */
interface Family {
  readonly child: ExactProcess;
  readonly below: readonly ExactProcess[];
}

function livesOf({ signals }: Host, pids: readonly number[]): ExactProcess[] {
  return pids.flatMap((pid) => {
    const life = signals.lifeOf(pid);
    if (life.kind !== "known") {
      return [];
    }
    return [life.value];
  });
}

/** Everything `root` started, by the child it is below; nothing when the host would not say. */
function familiesOf(host: Host, root: number): Family[] | undefined {
  const children = host.facts.children(root);
  if (children.kind !== "known") {
    return undefined;
  }
  const families: Family[] = [];
  for (const child of livesOf(host, children.value)) {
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

/** Signals what still runs of `members`, with what it started since; answers all of them that are not gone yet. */
function endLeft(host: Host, members: readonly ExactProcess[]): ExactProcess[] {
  const left = members.filter((member) => host.signals.presenceOf(member) !== "gone");
  const started = left.flatMap((member) => {
    const children = host.facts.children(member.pid);
    if (children.kind !== "known") {
      return [];
    }
    const lives = livesOf(host, children.value);
    // Had it ended before its children were read, its number could be another's by then, and so could they.
    if (host.signals.presenceOf(member) === "gone") {
      return [];
    }
    return lives;
  });
  const all = [...new Map([...left, ...started].map((member) => [member.pid, member])).values()];
  for (const member of all) {
    host.signals.signal(member, END_SIGNAL);
  }
  return all;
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

/** `terminate` is Codex's own request, and answers whether Codex says it ended the command. */
async function endTerminal(
  host: Host,
  root: number,
  terminate: () => Promise<boolean>,
): Promise<TerminalEnd> {
  const before = familiesOf(host, root);
  if (!(await terminate())) {
    return "refused";
  }
  if (before === undefined) {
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
    return left.length === 0 || undefined;
  }, until);
  if (isOver === true) {
    return "ended";
  }
  return "running";
}

export { endTerminal };
