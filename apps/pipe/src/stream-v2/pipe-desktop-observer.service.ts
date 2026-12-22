import type { AdapterFact } from "@seatd/protocol/pipe-interfaces.types";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import { claudeStreamAdapter } from "../adapters-v2/claude-stream-adapter.service.ts";
import { Lines, recordOf, textReader } from "../adapters-v2/pipe-lines.policy.ts";
import { describeError } from "../pipe/pipe-relay-framing.policy.ts";
import type { PipeChild, PipeRunDeps } from "../pipe/pipe-run.types.ts";
import { desktopTextOf } from "../translators-v2/desktop-translator.policy.ts";
import type { PipeStreamV2Session } from "./pipe-stream-v2.service.ts";

// Desktop's native protocol is also the output of its ACP and app-server
// bridges. Observe the child side of the existing relay: held, intercepted
// and withdrawn lines have not been sent. Do not synthesize a second wire.
class NativeObserver {
  readonly stream: PipeStreamV2Session;
  readonly generation: number;
  readonly owner: string;
  readonly lines = new Lines();
  readonly incoming = textReader();
  readonly outgoing = textReader();
  readonly adapter: ReturnType<typeof claudeStreamAdapter>;
  tail: Promise<void>;
  readonly failure = new AbortController();
  constructor(stream: PipeStreamV2Session, generation: number) {
    this.stream = stream;
    this.generation = generation;
    this.owner = stream.actions.owner;
    this.adapter = claudeStreamAdapter(this.owner);
    this.tail = this.adapter.driver.initialize(generation).then((initial) => this.publish(initial.facts));
  }

  publish(facts: readonly AdapterFact[]): void {
    if (!this.stream.publishAdapterFacts(facts, { child: this.generation })) {
      throw new Error("failed to record native protocol facts");
    }
  }

  observe(descriptor: "stdin" | "stdout", next: () => Promise<void>): Promise<void> {
    this.tail = this.tail
      .then(async () => {
        if (!this.failure.signal.aborted) {
          await next();
        }
      })
      .catch((error: unknown) => {
        this.failure.abort(error);
        // Raw capture and the Desktop relay remain usable after observation
        // fails. Never present the partial interpretation as sealed evidence.
        if (
          !this.stream.publish(
            { kind: "gap", stream: descriptor, reason: "adapter-stopped", detail: describeError(error) },
            { child: this.generation },
          )
        ) {
          throw error;
        }
      });
    return this.tail;
  }

  input(bytes?: Uint8Array): Promise<void> {
    return this.observe("stdin", async () => {
      const text = this.incoming.decode(bytes, { stream: bytes !== undefined });
      const frames = this.lines.push(text, bytes === undefined);
      const writes = frames.map((line) => {
        const frame = recordOf(line);
        if (frame?.type !== "user" || !isName(frame.uuid) || !isObject(frame.message)) {
          return null;
        }
        return this.adapter.driver.act({
          generation: this.generation,
          actor: this.owner,
          name: "input",
          id: frame.uuid,
          payload: { text: desktopTextOf(frame.message.content) },
        });
      });
      const results = await Promise.all(writes);
      for (const result of results) {
        if (result !== null && result.outcome === "accepted") {
          this.publish(result.facts);
        }
      }
    });
  }

  output(bytes?: Uint8Array): Promise<void> {
    return this.observe("stdout", async () => {
      const chunk = this.outgoing.decode(bytes, { stream: bytes !== undefined });
      const result = await this.adapter.driver.receive({
        chunk,
        generation: this.generation,
        isFinal: bytes === undefined,
      });
      this.publish(result.facts);
      if (result.unread !== undefined) {
        this.stream.publish(
          { kind: "gap", stream: "stdout", reason: "unreadable", detail: result.unread },
          { child: this.generation },
        );
      }
    });
  }
}

function attach(stream: PipeStreamV2Session, generation: number, child: PipeChild): PipeChild {
  const { input, output } = child;
  if (input === undefined || output === undefined) {
    return child;
  }
  const observer = new NativeObserver(stream, generation);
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

function observeDesktop(stream: PipeStreamV2Session, start: PipeRunDeps["start"]): PipeRunDeps["start"] {
  let generation = 0;
  return (argv: readonly string[], options: Parameters<PipeRunDeps["start"]>[1]): PipeChild => {
    const child = start(argv, options);
    generation += 1;
    return attach(stream, generation, child);
  };
}

export { observeDesktop };
