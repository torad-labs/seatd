import { CARRIED_TRANSLATOR_PROGRAM } from "./_acp-carried-translator-child.ts";
import { here } from "./_acp-launch-stops-scene.ts";
import { type End, ownChild } from "./_acp-owned-processes.ts";
import type { AskedSession } from "./acp-carried-launches.policy.ts";
import type { FolderSession } from "./acp-carried-records.policy.ts";
import type { LaunchWitness } from "./acp-launch-witness.adapter.ts";
import type { WitnessedRow } from "./acp-task-lifecycle.types.ts";

/*
 * A translator of the carried-launch tests that is a process of its own (`_acp-carried-scene.ts`,
 * `_acp-carried-translator-child.ts`): what the test asks of it is written to its input one line each and answered
 * one line each, in the order asked, and it can be killed outright or stopped where it is, as a real one can.
 */

/** The Bun that runs this test, to run the translator process with. */
const RUNTIME: string = Bun.argv[0] ?? "bun";

/** A translator that is a process of its own: what it is asked, it does there, and answers when it has. */
interface TranslatorProcess {
  /** A connection's witness in that process. Its rows are recorded there (`serve`). */
  connect(): Promise<LaunchWitness>;
  /** Takes over what `asked`'s session left, asking again until it holds a row or `forMs` has passed; its rows. */
  takeOver(asked: AskedSession, forMs?: number): Promise<readonly string[]>;
  rows(): Promise<readonly string[]>;
  closeAll(): Promise<void>;
  /**
   * Stops the carried row's command there and dies in the middle of it, as a translator that crashes does: where
   * the stop's signal is handed to the system, before it is sent or after. Settles once the process has ended.
   */
  dieStopping(rowId: string, dieAt: "beforeSignal" | "afterSignal"): Promise<void>;
  /** Stops it where it is, as SIGSTOP does, once it has done what it was asked: it holds what it held. */
  hang(): Promise<void>;
  /** Ends it as SIGKILL does, once it has done what it was asked, with no chance to give anything back. */
  kill(): Promise<void>;
}

/** One line at a time of what a child writes, in the order it wrote them. */
function linesOf(stream: ReadableStream<Uint8Array>): () => Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let held = "";
  return async (): Promise<string> => {
    for (;;) {
      const end = held.indexOf("\n");
      if (end >= 0) {
        const line = held.slice(0, end);
        held = held.slice(end + 1);
        return line;
      }
      const chunk = await reader.read();
      if (chunk.done) {
        throw new Error("the translator process ended before it answered");
      }
      held += decoder.decode(chunk.value, { stream: true });
    }
  };
}

/** How long a process's take-over asks again for, unless the test says. */
const TAKE_OVER_MS = 2000;

function rowsOf(said: Record<string, unknown>): readonly string[] {
  const { rows } = said;
  if (!Array.isArray(rows)) {
    throw new Error("the translator process answered no rows");
  }
  return rows.map(String);
}

/** What the process answered to being asked; nothing when it ended before it answered, which a test may ask of it. */
async function answerOrEnd(
  asking: Promise<Record<string, unknown>>,
): Promise<Record<string, unknown> | undefined> {
  try {
    return await asking;
  } catch (error: unknown) {
    if (!String(error).includes("ended before it answered")) {
      throw error;
    }
    return undefined;
  }
}

/** The witness a connection made in the process, as the test's own process holds it: what it is told goes there. */
function witnessSaid(said: Record<string, unknown>, tell: (asked: object) => void): LaunchWitness {
  const { dir, binDir, generation } = said;
  if (typeof dir !== "string" || typeof binDir !== "string" || typeof generation !== "string") {
    throw new Error(`no launch witness could be made in the translator process: ${JSON.stringify(said)}`);
  }
  return {
    dir,
    binDir,
    generation,
    // The translator's process is on the host the test is.
    origin: here(),
    noteRow: (row: WitnessedRow): void => tell({ do: "row", dir, row }),
    close: (): void => tell({ do: "close", dir }),
  };
}

function translatorProcessIn(
  root: string,
  world: { readonly ends: End[]; readonly session: FolderSession },
): TranslatorProcess {
  const { ends, session } = world;
  const child = Bun.spawn([RUNTIME, CARRIED_TRANSLATOR_PROGRAM, root, JSON.stringify(session)], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  });
  ends.push(ownChild(child));
  const next = linesOf(child.stdout);
  let last: Promise<unknown> = Promise.resolve();
  /** Asks one thing and reads its one answer; what is asked meanwhile waits its turn, and fails as it failed. */
  const ask = (asked: object): Promise<Record<string, unknown>> => {
    const answered = last.then(async (): Promise<Record<string, unknown>> => {
      child.stdin.write(`${JSON.stringify(asked)}\n`);
      await child.stdin.flush();
      const said: Record<string, unknown> = JSON.parse(await next());
      return said;
    });
    last = answered;
    return answered;
  };
  /** Asks what a witness is told with no answer to wait for; what is asked next fails as this did. */
  const tell = (asked: object): void => {
    ask(asked).catch(
      (error: unknown): Promise<number> =>
        Bun.write(Bun.stderr, `the translator process was not told: ${String(error)}\n`),
    );
  };
  return {
    connect: async (): Promise<LaunchWitness> => witnessSaid(await ask({ do: "connect" }), tell),
    takeOver: async (asked: AskedSession, forMs: number = TAKE_OVER_MS): Promise<readonly string[]> =>
      rowsOf(await ask({ do: "takeOver", asked, forMs })),
    rows: async (): Promise<readonly string[]> => rowsOf(await ask({ do: "rows" })),
    closeAll: async (): Promise<void> => {
      await ask({ do: "closeAll" });
    },
    dieStopping: async (rowId: string, dieAt: "beforeSignal" | "afterSignal"): Promise<void> => {
      const answered = await answerOrEnd(ask({ do: "stop", rowId, dieAt }));
      if (answered !== undefined) {
        throw new Error(`the translator process did not die at its signal: ${JSON.stringify(answered)}`);
      }
      await child.exited;
    },
    hang: async (): Promise<void> => {
      await last;
      child.kill("SIGSTOP");
    },
    kill: async (): Promise<void> => {
      await last;
      child.kill("SIGKILL");
      await child.exited;
    },
  };
}

export type { TranslatorProcess };
export { translatorProcessIn };
