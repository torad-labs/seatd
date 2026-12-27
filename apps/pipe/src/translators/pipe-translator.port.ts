import type { AdapterCatalog } from "@seatd/protocol/pipe-interfaces.types";
import type {
  NegotiationResult,
  TranslatorOutput,
  TranslatorRequirements,
  TranslatorStreamEvent,
} from "@seatd/protocol/pipe-translators.types";

type AcceptedNegotiation = Extract<NegotiationResult, { readonly ok: true }>;

interface TranslatorSessionContext {
  readonly source: string;
  readonly sessionId: string;
  readonly actor: string;
  readonly generation: number;
  readonly catalog: AdapterCatalog;
  readonly negotiation: AcceptedNegotiation;
}

interface ReplacementNotice {
  readonly generation: number;
  readonly catalog: AdapterCatalog;
  readonly negotiation: AcceptedNegotiation;
}

/** Something a client sent that did nothing: a line no translator could read, or an action that was not taken. */
interface ClientRefusal {
  readonly reason: string;
  readonly id?: string | undefined;
  readonly name?: string | undefined;
}

interface PipeTranslator {
  /** Whether it is gone for good, so that nothing more can be translated. */
  readonly hasEnded?: boolean;
  readonly name: string;
  readonly requirements: TranslatorRequirements;
  open(context: TranslatorSessionContext): Promise<TranslatorOutput> | TranslatorOutput;
  onStream(event: TranslatorStreamEvent): Promise<TranslatorOutput> | TranslatorOutput;
  onClient(line: string): Promise<TranslatorOutput> | TranslatorOutput;
  /**
   * How the client is told that something it sent went no further, in the client's own words for it. One without a way
   * to say so leaves it out, and the launcher says it on stderr.
   */
  onRefused?(refusal: ClientRefusal): TranslatorOutput;
  onReplacement(notice: ReplacementNotice): Promise<TranslatorOutput> | TranslatorOutput;
  close(): Promise<TranslatorOutput> | TranslatorOutput;
}

interface TranslatorSession {
  readonly hasEnded: boolean;
  readonly name: string;
  readonly negotiation: AcceptedNegotiation;
  readonly generation: number;
  readonly isClosed: boolean;
  onStream(event: TranslatorStreamEvent): Promise<TranslatorOutput>;
  onClient(line: string): Promise<TranslatorOutput>;
  /** What tells the client, or nothing when its translator has no way to. */
  onRefused(refusal: ClientRefusal): TranslatorOutput | undefined;
  replace(generation: number, catalog: AdapterCatalog): Promise<TranslatorOutput>;
  close(): Promise<TranslatorOutput>;
}

export type {
  AcceptedNegotiation,
  ClientRefusal,
  PipeTranslator,
  ReplacementNotice,
  TranslatorSession,
  TranslatorSessionContext,
};
