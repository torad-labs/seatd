import type { AdapterCatalog } from "@seatd/protocol/pipe-interfaces.types";
import { negotiateTranslator } from "@seatd/protocol/pipe-translators";
import type { TranslatorOutput, TranslatorStreamEvent } from "@seatd/protocol/pipe-translators.types";
import type { ClientRefusal, PipeTranslator, TranslatorSession } from "./pipe-translator.port.ts";
import { emptyTranslatorOutput } from "./translator-wire.policy.ts";

interface OpenTranslatorOptions {
  readonly source: string;
  readonly sessionId: string;
  readonly actor: string;
  readonly generation: number;
  readonly catalog: AdapterCatalog;
}

interface OpenedTranslator {
  readonly session: ManagedTranslatorSession;
  readonly initial: TranslatorOutput;
}

class ManagedTranslatorSession implements TranslatorSession {
  readonly translator: PipeTranslator;
  generation: number;
  isClosed: boolean;

  constructor(translator: PipeTranslator, generation: number) {
    this.translator = translator;
    this.generation = generation;
    this.isClosed = false;
  }

  get name(): string {
    return this.translator.name;
  }

  get hasEnded(): boolean {
    return this.translator.hasEnded === true;
  }

  async onStream(event: TranslatorStreamEvent): Promise<TranslatorOutput> {
    return await this.translate(event);
  }

  /** A built-in translator can deliver in the same call as the record, without a second event queue. */
  translate(event: TranslatorStreamEvent): ReturnType<PipeTranslator["onStream"]> {
    if (this.isClosed) {
      return emptyTranslatorOutput();
    }
    if (event.kind === "fact" && event.fact.generation !== this.generation) {
      return emptyTranslatorOutput();
    }
    if (event.kind === "outcome" && event.receipt.generation !== this.generation) {
      return emptyTranslatorOutput();
    }
    return this.translator.onStream(event);
  }

  async onClient(line: string): Promise<TranslatorOutput> {
    return await this.accept(line);
  }

  accept(line: string): ReturnType<PipeTranslator["onClient"]> {
    if (this.isClosed) {
      return emptyTranslatorOutput();
    }
    return this.translator.onClient(line);
  }

  onRefused(refusal: ClientRefusal): TranslatorOutput | undefined {
    if (this.isClosed) {
      return undefined;
    }
    return this.translator.onRefused?.(refusal);
  }

  async replace(generation: number, catalog: AdapterCatalog): Promise<TranslatorOutput> {
    const verdict = negotiateTranslator(catalog, this.translator.requirements);
    if (!verdict.ok) {
      throw new Error(verdict.reason);
    }
    this.generation = generation;
    return await this.translator.onReplacement({ generation, catalog, negotiation: verdict });
  }

  async close(): Promise<TranslatorOutput> {
    if (this.isClosed) {
      return emptyTranslatorOutput();
    }
    this.isClosed = true;
    return await this.translator.close();
  }
}

async function openTranslator(
  translator: PipeTranslator,
  options: OpenTranslatorOptions,
): Promise<OpenedTranslator> {
  const verdict = negotiateTranslator(options.catalog, translator.requirements);
  if (!verdict.ok) {
    throw new Error(verdict.reason);
  }
  const initial = await translator.open({
    source: options.source,
    sessionId: options.sessionId,
    actor: options.actor,
    generation: options.generation,
    catalog: options.catalog,
    negotiation: verdict,
  });
  return { session: new ManagedTranslatorSession(translator, options.generation), initial };
}

export type { OpenedTranslator };
export { openTranslator };
