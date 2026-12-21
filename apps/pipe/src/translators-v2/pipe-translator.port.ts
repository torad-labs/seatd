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

interface PipeTranslator {
  readonly name: string;
  readonly requirements: TranslatorRequirements;
  open(context: TranslatorSessionContext): Promise<TranslatorOutput> | TranslatorOutput;
  onStream(event: TranslatorStreamEvent): Promise<TranslatorOutput> | TranslatorOutput;
  onClient(line: string): Promise<TranslatorOutput> | TranslatorOutput;
  onReplacement(notice: ReplacementNotice): Promise<TranslatorOutput> | TranslatorOutput;
  close(): Promise<TranslatorOutput> | TranslatorOutput;
}

interface TranslatorSession {
  readonly name: string;
  readonly negotiation: AcceptedNegotiation;
  readonly generation: number;
  readonly isClosed: boolean;
  onStream(event: TranslatorStreamEvent): Promise<TranslatorOutput>;
  onClient(line: string): Promise<TranslatorOutput>;
  replace(generation: number, catalog: AdapterCatalog): Promise<TranslatorOutput>;
  close(): Promise<TranslatorOutput>;
}

export type {
  AcceptedNegotiation,
  PipeTranslator,
  ReplacementNotice,
  TranslatorSession,
  TranslatorSessionContext,
};
