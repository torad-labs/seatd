import { hostFacts } from "#adapters/transcripts/_process-scope-fixtures.ts";

const BLANKS = /\s+/u;

/*
 * What a test reads of another process, the same way on Linux and macOS, where /proc exists on one: the host's own facts
 * for its start and its children, and `ps` for its command line, which prints it on both.
 */

/** `pid`'s start as the host reads it, the form the wire's `procStart` takes: ticks on Linux, microseconds on macOS. */
export function startOf(pid: number): string {
  const fact = hostFacts().fact(pid);
  if (fact.kind !== "known") {
    throw new Error(`process ${pid} is not readable: ${fact.kind}`);
  }
  return fact.value.start;
}

/** The words of `pid`'s command line, as `ps` prints it. Empty for a process that is gone. */
export async function argumentsOf(pid: number): Promise<readonly string[]> {
  const shown = Bun.spawn(["ps", "-ww", "-o", "args=", "-p", String(pid)], {
    stdout: "pipe",
    stderr: "ignore",
  });
  const [text] = await Promise.all([new Response(shown.stdout).text(), shown.exited]);
  return text.split(BLANKS).filter((word) => word.length > 0);
}

/** The direct children of `pid` whose command line holds `word`, as the host reads its children. */
export async function childrenWithArgument(pid: number, word: string): Promise<readonly number[]> {
  const children = hostFacts().children(pid);
  if (children.kind !== "known") {
    return [];
  }
  const found: number[] = [];
  for (const child of children.value) {
    if ((await argumentsOf(child)).includes(word)) {
      found.push(child);
    }
  }
  return found;
}
