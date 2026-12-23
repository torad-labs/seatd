import type { AdapterFact, Fields } from "@seatd/protocol/pipe-interfaces.types";
import type { TranslatorAction } from "@seatd/protocol/pipe-translators.types";
import { CATALOG } from "../adapters-v2/claude-catalog.policy.ts";
import { claudeWire } from "../adapters-v2/claude-stream-adapter.service.ts";
import { Lines, textReader } from "../adapters-v2/pipe-lines.policy.ts";
import { describeError } from "../pipe/pipe-relay-framing.policy.ts";
import type { PipeChild, PipeRunDeps } from "../pipe/pipe-run.types.ts";
import { runUntilDone } from "../pipe/pipe-stream-drain.service.ts";
import { nativeDesktop } from "../translators-v2/native-desktop.service.ts";
import type { TranslatorSession } from "../translators-v2/pipe-translator.port.ts";
import { openTranslator } from "../translators-v2/pipe-translator.service.ts";
import { Strand } from "./pipe-driver-strand.service.ts";
import { nativeOutput } from "./pipe-native-output.service.ts";
import { NativeReceipts } from "./pipe-native-receipts.service.ts";
import type { PipeStreamV2Session } from "./pipe-stream-v2.service.ts";

interface FactRecord extends Pick<PipeStreamV2Session, "publish" | "publishAdapterFacts"> {
  readonly actions?: PipeStreamV2Session["actions"];
}

interface Launch {
  readonly owner: string;
  readonly source: string;
  readonly stream: FactRecord | undefined;
  readonly results: Set<string>;
  readonly listeners: ((facts: readonly AdapterFact[]) => void)[];
}

type Settlement = (isWritten: boolean) => readonly AdapterFact[];

/** One adapter/translator pair per physical child. A replacement never inherits a permission or a partial line. */
class NativeSession {
  readonly launch: Launch;
  readonly generation: number;
  readonly wire: ReturnType<typeof claudeWire>;
  readonly lines = new Lines();
  readonly incoming = textReader();
  readonly outgoing = textReader();
  readonly strand = new Strand((error) => this.gap(error));
  readonly translation: Promise<TranslatorSession>;
  readonly answers: Settlement[] = [];
  readonly receipts?: NativeReceipts;
  isIncomplete: boolean;
  sequence = 0;

  constructor(launch: Launch, generation: number, adapter: string | undefined) {
    this.isIncomplete = false;
    this.launch = launch;
    this.generation = generation;
    this.wire = claudeWire(launch.owner, launch.results, adapter);
    if (launch.stream?.actions !== undefined) {
      this.receipts = new NativeReceipts(launch.stream.actions, generation);
      this.receipts.bind();
    }
    this.translation = this.open();
  }

  async open(): Promise<TranslatorSession> {
    const { owner, source } = this.launch;
    const { adapter } = this.wire;
    const opened = await openTranslator(
      nativeDesktop((frame) => this.control(frame)),
      {
        source,
        sessionId: source,
        actor: owner,
        generation: this.generation,
        catalog: adapter.catalog,
      },
    );
    if (!opened.ok) {
      throw new Error(opened.negotiation.reason);
    }
    await adapter.driver.initialize(this.generation);
    return opened.session;
  }

  control(frame: Fields): void {
    if (frame.type === "control_response") {
      const answer = this.wire.reserve(frame.response);
      if (answer !== undefined) {
        this.answers.push(answer);
      }
    } else {
      this.tell(this.wire.said(frame));
    }
  }

  gap(error: unknown): void {
    if (this.isIncomplete) {
      return;
    }
    this.isIncomplete = true;
    this.launch.stream?.publish(
      { kind: "gap", stream: "journal", reason: "adapter-stopped", detail: describeError(error) },
      { child: this.generation },
    );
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
      this.gap(new Error("failed to record native protocol facts"));
    }
    for (const fact of facts) {
      this.receipts?.record(fact);
    }
  }

  // The relay has already admitted this line to the physical writer. It must never be inserted a second time by
  // the action socket. The adapter's text rendering is for non-native clients only.
  async dispatch(action: TranslatorAction): Promise<void> {
    const { id, name, actor, generation, payload } = action;
    const result = await this.wire.adapter.driver.act({ id, name, actor, generation, payload });
    if (result.outcome !== "accepted") {
      return;
    }
    if (this.receipts !== undefined && !this.isIncomplete) {
      const end = this.receipts.dispatch(action);
      if (end !== undefined) {
        this.answers.push((isWritten) => {
          end(isWritten);
          return [];
        });
      }
    }
    this.tell(result.facts);
  }

  async accept(bytes?: Uint8Array): Promise<Settlement[]> {
    const session = await this.translation;
    const text = this.incoming.decode(bytes, { stream: bytes !== undefined });
    const { skipped } = this.lines;
    const lines = this.lines.push(text, bytes === undefined);
    if (this.lines.skipped !== skipped) {
      this.launch.stream?.publish(
        { kind: "gap", reason: "unreadable", stream: "stdin", detail: "overlong input" },
        { child: this.generation },
      );
    }
    await runUntilDone(0, async (index) => {
      const line = lines[index];
      if (line === undefined) {
        return { kind: "done" };
      }
      const { actions } = await session.onClient(line);
      const [message] = actions;
      if (message !== undefined) {
        await this.dispatch(message);
      }
      return { kind: "continue", next: index + 1 };
    });
    return this.answers.splice(0);
  }

  async forward(write: () => void | Promise<void>, bytes?: Uint8Array): Promise<void> {
    const answers = await this.strand
      .run(() => this.accept(bytes))
      .catch((error: unknown) => {
        this.gap(error);
        return this.answers.splice(0);
      });
    let isWritten = false;
    try {
      // A blocked write cannot hold the adapter strand: the program might be waiting for us to read its output.
      await write();
      isWritten = true;
    } finally {
      if (answers.length > 0) {
        await this.strand
          .run(() => {
            this.tell(answers.flatMap((answer) => answer(isWritten)));
            return Promise.resolve();
          })
          .catch((error: unknown) => this.gap(error));
      }
    }
  }

  async output(bytes?: Uint8Array): Promise<Uint8Array | undefined> {
    const session = await this.translation;
    const { driver } = this.wire.adapter;
    const { generation } = this;
    const chunk = this.outgoing.decode(bytes, { stream: bytes !== undefined });
    const result = await driver.receive({ chunk, generation, isFinal: bytes === undefined });
    this.tell(result.facts);
    if (result.unread !== undefined) {
      this.launch.stream?.publish(
        { kind: "gap", stream: "stdout", reason: "unreadable", detail: result.unread },
        { child: generation },
      );
    }
    if (bytes === undefined) {
      return undefined;
    }
    this.sequence += 1;
    const output = await session.onStream({
      kind: "output",
      descriptor: "stdout",
      child: generation,
      seq: this.sequence,
      at: 0,
      base64: bytes.toBase64(),
    });
    return output.rawBytes?.[0];
  }

  async chunk(bytes: Uint8Array): Promise<Uint8Array> {
    // Interpretation failures leave a gap, never lost stdout.
    const translated = await this.strand
      .run(() => this.output(bytes))
      .catch((error: unknown) => {
        this.gap(error);
        return bytes;
      });
    return translated ?? bytes;
  }

  async finish(isComplete: boolean): Promise<void> {
    const { driver } = this.wire.adapter;
    try {
      await this.strand.run(async () => {
        if (isComplete) {
          await this.output();
        } else {
          this.tell(driver.retire());
        }
      });
    } finally {
      await driver.close();
      await (await this.translation).close();
    }
  }
}

function nativeSession(
  start: PipeRunDeps["start"],
  stream?: FactRecord,
  source = stream?.actions?.source ?? "launcher",
): Pick<PipeRunDeps, "start" | "programFacts"> {
  const launch: Launch = {
    owner: stream?.actions?.owner ?? "launcher",
    source,
    stream,
    results: new Set(),
    listeners: [],
  };
  const programs = { generation: 0 };
  return {
    start: (argv: readonly string[], options: Parameters<PipeRunDeps["start"]>[1]): PipeChild => {
      const child = start(argv, options);
      programs.generation += 1;
      const { input, output } = child;
      if (input === undefined || output === undefined) {
        return child;
      }
      const session = new NativeSession(launch, programs.generation, options.nativeAdapter);
      return {
        ...child,
        commitDriver(): void {
          child.commitDriver?.();
          session.receipts?.bind();
        },
        input: {
          write: (bytes: Uint8Array) => session.forward(() => input.write(bytes), bytes),
          end: () => session.forward(() => input.end()),
        },
        output: nativeOutput(output, session),
      };
    },
    programFacts: {
      catalog: CATALOG,
      get generation(): number {
        return programs.generation;
      },
      onFacts(listener: (facts: readonly AdapterFact[]) => void): void {
        launch.listeners.push(listener);
      },
    },
  };
}

export type { FactRecord };
export { nativeSession };
