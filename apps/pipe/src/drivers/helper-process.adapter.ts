import type { Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { describeError } from "../pipe/pipe-relay-framing.policy.ts";
import { SYSTEM_TIMER, within } from "../pipe/pipe-timer.service.ts";
import { framed, Lines, textReader } from "./pipe-lines.policy.ts";

/*
 * A program of the user's that adapts or translates for the launcher: one JSON line introduces it, and from then on it
 * answers each numbered line it is given with one of its own. It is given a time to answer in, and what it said last
 * on stderr goes into the reason when it does not.
 */

const ANSWER_MS = 30_000;
const LAST_WORDS_MS = 100;
/** What a helper may need of the launcher's environment to run at all. */
const PASSED = ["PATH", "HOME", "TMPDIR", "LANG"];

type Child = Bun.Subprocess<"pipe", "pipe", "pipe">;

interface HelperOptions {
  /** What it is, for the words of a failure. */
  readonly what: string;
  readonly argv: readonly string[];
  readonly timeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

async function* repliesOf(child: Child): AsyncGenerator<unknown, void> {
  const lines = new Lines();
  const decoder = textReader();
  for await (const chunk of child.stdout) {
    for (const line of lines.push(decoder.decode(chunk, { stream: true }))) {
      yield JSON.parse(line);
    }
  }
}

class HelperProcess {
  readonly #child: Child;
  readonly #options: HelperOptions;
  readonly #replies: AsyncGenerator<unknown, void>;
  readonly #stderr: Promise<void>;
  readonly #lifetime = new AbortController();
  #lastWords = "";
  #sequence = 0;
  #isAnswering: boolean;

  constructor(options: HelperOptions) {
    options.signal?.throwIfAborted();
    this.#options = options;
    this.#child = Bun.spawn([...options.argv], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: Object.fromEntries(
        PASSED.flatMap((name): [string, string][] => {
          const value = process.env[name];
          if (value === undefined) {
            return [];
          }
          return [[name, value]];
        }),
      ),
      ...(options.signal !== undefined && { signal: options.signal }),
    });
    this.#replies = repliesOf(this.#child);
    this.#stderr = this.#listen();
    this.#isAnswering = false;
  }

  get isClosed(): boolean {
    return this.#lifetime.signal.aborted;
  }

  async #listen(): Promise<void> {
    const lines = new Lines();
    const decoder = textReader();
    for await (const chunk of this.#child.stderr) {
      const said = lines
        .push(decoder.decode(chunk, { stream: true }))
        .filter((line) => line.trim().length > 0);
      this.#lastWords = said.at(-1) ?? this.#lastWords;
    }
  }

  async #next(): Promise<unknown> {
    const read = await this.#replies.next();
    if (read.done === true) {
      throw new Error("it ended");
    }
    return read.value;
  }

  /**
   * Runs one step with it, which has to be over in time: one that no longer reads its input answers as little as one
   * that says nothing. Any failure ends it, since what it would say next answers nobody knows what.
   */
  async #step<Value>(step: () => Promise<Value>): Promise<Value> {
    if (this.#isAnswering || this.isClosed) {
      throw new Error(`the ${this.#options.what} is not running`);
    }
    this.#isAnswering = true;
    const milliseconds = this.#options.timeoutMs ?? ANSWER_MS;
    try {
      const done = await within(SYSTEM_TIMER, step(), { milliseconds });
      if (done.kind === "timeout") {
        throw new Error(`no answer within ${milliseconds} ms`);
      }
      return done.value;
    } catch (error: unknown) {
      await this.close();
      let said = "";
      if (this.#lastWords.length > 0) {
        said = `; it last said: ${this.#lastWords}`;
      }
      throw new Error(`the ${this.#options.what} failed: ${describeError(error)}${said}`, { cause: error });
    } finally {
      this.#isAnswering = false;
    }
  }

  /** What it says of itself before it is asked anything. */
  introduction<Value>(read: (value: unknown) => Value): Promise<Value> {
    return this.#step(async () => read(await this.#next()));
  }

  exchange<Value>(request: Fields, read: (value: Fields) => Value): Promise<Value> {
    return this.#step(async () => {
      this.#sequence += 1;
      const sequence = this.#sequence;
      this.#child.stdin.write(framed({ ...request, sequence }));
      await this.#child.stdin.flush();
      const value = await this.#next();
      if (!isObject(value) || value.sequence !== sequence) {
        throw new Error("its answer is not the one to this request");
      }
      return read(value);
    });
  }

  async close(): Promise<void> {
    this.#lifetime.abort();
    if (this.#child.exitCode === null && this.#child.signalCode === null) {
      this.#child.kill("SIGKILL");
    }
    await this.#child.exited;
    // Something it started may outlive it and hold its stderr open, and is not waited for.
    await within(SYSTEM_TIMER, this.#stderr, { milliseconds: LAST_WORDS_MS });
  }
}

export type { HelperOptions };
export { HelperProcess };
