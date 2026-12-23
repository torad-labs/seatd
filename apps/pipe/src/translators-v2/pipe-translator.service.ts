import type { AdapterCatalog } from "@seatd/protocol/pipe-interfaces.types";
import { isTranslatorStreamEvent, negotiateTranslator } from "@seatd/protocol/pipe-translators";
import type {
  NegotiationResult,
  TranslatorOutput,
  TranslatorStreamEvent,
} from "@seatd/protocol/pipe-translators.types";
import type {
  AcceptedNegotiation,
  ClientRefusal,
  PipeTranslator,
  TranslatorSession,
} from "./pipe-translator.port.ts";
import { emptyTranslatorOutput } from "./translator-wire.policy.ts";

interface OpenTranslatorOptions {
  readonly source: string;
  readonly sessionId: string;
  readonly actor: string;
  readonly generation: number;
  readonly catalog: AdapterCatalog;
}

type OpenTranslatorResult =
  | {
      readonly ok: true;
      readonly session: ManagedTranslatorSession;
      readonly initial: TranslatorOutput;
    }
  | {
      readonly ok: false;
      readonly negotiation: Extract<NegotiationResult, { readonly ok: false }>;
    };

class ManagedTranslatorSession implements TranslatorSession {
  readonly translator: PipeTranslator;
  negotiation: AcceptedNegotiation;
  generation: number;
  readonly lifetime = new AbortController();

  constructor(translator: PipeTranslator, negotiation: AcceptedNegotiation, generation: number) {
    this.translator = translator;
    this.negotiation = negotiation;
    this.generation = generation;
  }

  get name(): string {
    return this.translator.name;
  }

  get hasEnded(): boolean {
    return this.translator.hasEnded === true;
  }

  get isClosed(): boolean {
    return this.lifetime.signal.aborted;
  }

  async onStream(event: TranslatorStreamEvent): Promise<TranslatorOutput> {
    return await this.translate(event);
  }

  /** A built-in translator can deliver in the same call as the record, without a second event queue. */
  translate(event: TranslatorStreamEvent): ReturnType<PipeTranslator["onStream"]> {
    if (this.lifetime.signal.aborted || !isTranslatorStreamEvent(event)) {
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
    if (this.lifetime.signal.aborted) {
      return emptyTranslatorOutput();
    }
    return this.translator.onClient(line);
  }

  onRefused(refusal: ClientRefusal): TranslatorOutput | undefined {
    if (this.lifetime.signal.aborted) {
      return undefined;
    }
    return this.translator.onRefused?.(refusal);
  }

  async replace(generation: number, catalog: AdapterCatalog): Promise<TranslatorOutput> {
    if (this.lifetime.signal.aborted) {
      throw new Error("translator session closed");
    }
    if (!Number.isSafeInteger(generation) || generation <= this.generation) {
      throw new Error("replacement requires advancing generation");
    }
    const verdict = negotiateTranslator(catalog, this.translator.requirements);
    if (!verdict.ok) {
      throw new Error(verdict.reason);
    }
    this.generation = generation;
    this.negotiation = verdict;
    return await this.translator.onReplacement({ generation, catalog, negotiation: verdict });
  }

  async close(): Promise<TranslatorOutput> {
    if (this.lifetime.signal.aborted) {
      return emptyTranslatorOutput();
    }
    this.lifetime.abort();
    return await this.translator.close();
  }
}

async function openTranslator(
  translator: PipeTranslator,
  options: OpenTranslatorOptions,
): Promise<OpenTranslatorResult> {
  if (!Number.isSafeInteger(options.generation) || options.generation <= 0) {
    throw new Error("invalid initial generation");
  }
  const verdict = negotiateTranslator(options.catalog, translator.requirements);
  if (!verdict.ok) {
    return { ok: false, negotiation: verdict };
  }
  const initial = await translator.open({
    source: options.source,
    sessionId: options.sessionId,
    actor: options.actor,
    generation: options.generation,
    catalog: options.catalog,
    negotiation: verdict,
  });
  return {
    ok: true,
    session: new ManagedTranslatorSession(translator, verdict, options.generation),
    initial,
  };
}

export type { OpenTranslatorOptions, OpenTranslatorResult };
export { openTranslator };
