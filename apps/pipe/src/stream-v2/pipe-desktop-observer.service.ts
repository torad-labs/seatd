import type { AdapterFact } from "@seatd/protocol/pipe-interfaces.types";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import { CATALOG } from "../adapters-v2/claude-catalog.policy.ts";
import { claudeWire } from "../adapters-v2/claude-stream-adapter.service.ts";
import { Lines, recordOf, textReader } from "../adapters-v2/pipe-lines.policy.ts";
import { describeError } from "../pipe/pipe-relay-framing.policy.ts";
import type { PipeChild, PipeRunDeps } from "../pipe/pipe-run.types.ts";
import { desktopTextOf } from "../translators-v2/desktop-translator.policy.ts";
import type { PipeStreamV2Session } from "./pipe-stream-v2.service.ts";

/*
 * Claude Desktop reads and writes the program's own wire, which is also what its ACP and Codex bridges speak, so its
 * lines pass as they are and are read here as they go by: on the program's side of the relay, where a line held or
 * withdrawn has not been sent. What they come to is told to whoever counts it, and recorded where there is a journal.
 */

/** Where what the lines come to is recorded. */
interface FactRecord extends Pick<PipeStreamV2Session, "publish" | "publishAdapterFacts"> {
  readonly actions: Pick<PipeStreamV2Session["actions"], "owner">;
}

/** What every program of one launch shares. */
interface Launch {
  readonly owner: string;
  readonly stream: FactRecord | undefined;
  /** Results seen: a resumed conversation replays those of the program before it. */
  readonly results: Set<string>;
  readonly listeners: ((facts: readonly AdapterFact[]) => void)[];
}

class NativeObserver {
  readonly launch: Launch;
  readonly generation: number;
  readonly lines = new Lines();
  readonly incoming = textReader();
  readonly outgoing = textReader();
  readonly wire: ReturnType<typeof claudeWire>;
  tail: Promise<unknown>;
  /** Set once the journal has said it lacks something, after which it is told no more of what these lines mean. */
  isIncomplete: boolean;
  constructor(launch: Launch, generation: number) {
    this.launch = launch;
    this.generation = generation;
    this.isIncomplete = false;
    this.wire = claudeWire(launch.owner, launch.results);
    this.tail = this.wire.adapter.driver.initialize(generation);
  }

  tell(facts: readonly AdapterFact[]): void {
    if (facts.length === 0) {
      return;
    }
    for (const listener of this.launch.listeners) {
      listener(facts);
    }
    const { stream } = this.launch;
    if (
      stream !== undefined &&
      !this.isIncomplete &&
      !stream.publishAdapterFacts(facts, { child: this.generation })
    ) {
      throw new Error("failed to record native protocol facts");
    }
  }

  /** Raw capture and the Desktop relay go on after an observation fails. A partial reading is never sealed evidence. */
  observe(descriptor: "stdin" | "stdout", next: () => Promise<void>): Promise<unknown> {
    this.tail = this.tail.then(next).catch((error: unknown) => {
      if (this.isIncomplete) {
        return;
      }
      this.isIncomplete = true;
      const { stream } = this.launch;
      if (
        stream !== undefined &&
        !stream.publish(
          { kind: "gap", stream: descriptor, reason: "adapter-stopped", detail: describeError(error) },
          { child: this.generation },
        )
      ) {
        throw error;
      }
    });
    return this.tail;
  }

  async said(line: string): Promise<readonly AdapterFact[]> {
    const frame = recordOf(line);
    if (frame === undefined) {
      return [];
    }
    if (frame.type !== "user" || !isName(frame.uuid) || !isObject(frame.message)) {
      return this.wire.said(frame);
    }
    const sent = await this.wire.adapter.driver.act({
      generation: this.generation,
      actor: this.launch.owner,
      name: "input",
      id: frame.uuid,
      payload: { text: desktopTextOf(frame.message.content) },
    });
    return sent.facts;
  }

  input(bytes?: Uint8Array): Promise<unknown> {
    return this.observe("stdin", async () => {
      const text = this.incoming.decode(bytes, { stream: bytes !== undefined });
      const said = await Promise.all(
        this.lines.push(text, bytes === undefined).map((_line) => this.said(_line)),
      );
      this.tell(said.flat());
    });
  }

  output(bytes?: Uint8Array): Promise<unknown> {
    return this.observe("stdout", async () => {
      const chunk = this.outgoing.decode(bytes, { stream: bytes !== undefined });
      const result = await this.wire.adapter.driver.receive({
        chunk,
        generation: this.generation,
        isFinal: bytes === undefined,
      });
      this.tell(result.facts);
      if (result.unread !== undefined) {
        this.launch.stream?.publish(
          { kind: "gap", stream: "stdout", reason: "unreadable", detail: result.unread },
          { child: this.generation },
        );
      }
    });
  }
}

function attach(launch: Launch, generation: number, child: PipeChild): PipeChild {
  const { input, output } = child;
  if (input === undefined || output === undefined) {
    return child;
  }
  const observer = new NativeObserver(launch, generation);
  return {
    ...child,
    input: {
      async write(bytes: Uint8Array): Promise<void> {
        await observer.input(bytes);
        await input.write(bytes);
      },
      async end(): Promise<void> {
        await observer.input();
        await input.end();
      },
    },
    output: {
      [Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
        const inner = output[Symbol.asyncIterator]();
        return {
          async next(): Promise<IteratorResult<Uint8Array>> {
            const read = await inner.next();
            await observer.output(read.value);
            return read;
          },
          ...(inner.return !== undefined && { return: inner.return.bind(inner) }),
        };
      },
    },
  };
}

/** Starts programs whose lines are read as they pass, and tells what they come to; also of a launch with no journal. */
function observeDesktop(
  start: PipeRunDeps["start"],
  stream?: FactRecord,
): Pick<PipeRunDeps, "start" | "programFacts"> {
  const launch: Launch = {
    owner: stream?.actions.owner ?? "launcher",
    stream,
    results: new Set(),
    listeners: [],
  };
  const programs = { generation: 0 };
  return {
    start: (argv: readonly string[], options: Parameters<PipeRunDeps["start"]>[1]): PipeChild => {
      const child = start(argv, options);
      programs.generation += 1;
      return attach(launch, programs.generation, child);
    },
    programFacts: {
      catalog: CATALOG,
      get generation(): number {
        return programs.generation;
      },
      onFacts: (listener: (facts: readonly AdapterFact[]) => void): void => {
        launch.listeners.push(listener);
      },
    },
  };
}

export type { FactRecord };
export { observeDesktop };
