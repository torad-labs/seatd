import type { AdapterFact } from "@seatd/protocol/pipe-interfaces.types";
import { isCatalogFact } from "@seatd/protocol/pipe-interfaces-catalog";
import type { RecordedProtocolLine } from "@seatd/protocol/pipe-recording";
import type { PipeStreamV2Frame as Frame } from "@seatd/protocol/pipe-stream.types";
import { adapterFactFromFrame } from "@seatd/protocol/pipe-stream-facts";
import type { TranslatorOutput } from "@seatd/protocol/pipe-translators.types";
import type { PipeAdapter } from "../drivers/pipe-adapter.port.ts";
import { DEFAULT_VOLATILE_KEYS } from "../pipe/pipe-protocol-corpus.policy.ts";
import { eachRow } from "../pipe/pipe-stream-drain.service.ts";
import type { TranslatorSession } from "../translators/pipe-translator.port.ts";
import { eventOf } from "./pipe-frame-event.policy.ts";
import { equal } from "./pipe-replay.service.ts";

type Source = Pick<PipeAdapter, "catalog"> & Partial<Pick<PipeAdapter, "driver">>;
class ReplayTranslation {
  readonly adapter: Source;
  readonly session: TranslatorSession;
  readonly actual: unknown[] = [];
  readonly expected: unknown[] = [];
  readonly input: string[] = [];
  readonly forwarded: string[] = [];
  readonly write: (bytes: string | Uint8Array) => void;
  constructor(adapter: Source, session: TranslatorSession, write: (bytes: string | Uint8Array) => void) {
    this.adapter = adapter;
    this.session = session;
    this.write = write;
  }
  get driver(): PipeAdapter["driver"] {
    const { driver } = this.adapter;
    if (driver === undefined) {
      throw new Error("legacy recording needs a native adapter");
    }
    return driver;
  }
  accept(output: TranslatorOutput): void {
    for (const text of output.frames) {
      this.actual.push(JSON.parse(text));
    }
    this.forwarded.push(...(output.rawInput ?? []));
  }
  async facts(facts: readonly AdapterFact[], at: number): Promise<void> {
    await eachRow(facts, async (fact) => {
      this.accept(await this.session.onStream({ kind: "fact", child: 1, seq: at + 1, at, fact }));
    });
  }
  async legacy(row: RecordedProtocolLine, index: number): Promise<void> {
    const text = `${row.raw ?? JSON.stringify(row.frame)}\n`;
    if (row.dir === "app->cli") {
      this.input.push(text);
      const output = await this.session.onClient(text);
      this.accept(output);
      await eachRow(output.actions, async (action) => {
        const result = await this.driver.act(action);
        await this.facts(result.facts, index);
      });
    } else {
      this.expected.push(row.frame);
      this.accept(
        await this.session.onStream({
          kind: "output",
          child: 1,
          seq: index + 1,
          at: index,
          descriptor: "stdout",
          text,
        }),
      );
      const result = await this.driver.receive({ generation: 1, chunk: text });
      await this.facts(result.facts, index);
    }
  }
  async compare(rows: readonly RecordedProtocolLine[], initial: TranslatorOutput): Promise<void> {
    this.accept(initial);
    await this.driver.initialize(1);
    await eachRow(rows, (row, index) => this.legacy(row, index));
    this.accept(await this.session.close());
    if (this.session.name === "passthrough") {
      equal(this.input, this.forwarded);
    }
    equal(this.expected, this.actual, DEFAULT_VOLATILE_KEYS);
    this.write(`${JSON.stringify({ compared: rows.length, divergences: 0 })}\n`);
  }
  render(output: TranslatorOutput): void {
    for (const bytes of [...output.frames, ...(output.rawBytes ?? [])]) {
      this.write(bytes);
    }
  }
  async replay(frames: readonly Frame[], initial: TranslatorOutput): Promise<void> {
    this.render(initial);
    const { catalog } = this.adapter;
    await eachRow(frames, async (frame) => {
      if (frame.kind === "fact" && !isCatalogFact(adapterFactFromFrame(frame), catalog)) {
        throw new Error("translator recording outside adapter catalog");
      }
      const event = eventOf(frame, catalog);
      if (event !== undefined) {
        this.render(await this.session.onStream(event));
      }
    });
    this.render(await this.session.close());
  }
}

export type { Source };
export { ReplayTranslation };
