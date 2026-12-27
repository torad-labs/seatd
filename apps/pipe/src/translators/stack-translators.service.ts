import { mergeTranslatorRequirements, negotiateTranslator } from "@seatd/protocol/pipe-translators";
import type {
  TranslatorOutput,
  TranslatorRequirements,
  TranslatorStreamEvent,
} from "@seatd/protocol/pipe-translators.types";
import type {
  AcceptedNegotiation,
  ClientRefusal,
  PipeTranslator,
  ReplacementNotice,
  TranslatorSessionContext,
} from "./pipe-translator.port.ts";
import { emptyTranslatorOutput, mergeTranslatorOutputs } from "./translator-wire.policy.ts";

function negotiateLayer(
  layer: PipeTranslator,
  catalog: TranslatorSessionContext["catalog"],
): AcceptedNegotiation {
  const verdict = negotiateTranslator(catalog, layer.requirements);
  if (!verdict.ok) {
    throw new Error(verdict.reason);
  }
  return verdict;
}

class StackedTranslator implements PipeTranslator {
  readonly name: string;
  readonly requirements: TranslatorRequirements;
  readonly layers: readonly PipeTranslator[];

  constructor(layers: readonly PipeTranslator[], name?: string) {
    const [first, ...rest] = layers;
    if (first === undefined) {
      throw new Error("stackTranslators requires a base translator");
    }
    let merged = first.requirements;
    for (const addon of rest) {
      merged = mergeTranslatorRequirements(merged, addon.requirements);
    }
    this.name = name ?? merged.translator;
    this.requirements = { ...merged, translator: this.name };
    this.layers = layers;
  }

  get hasEnded(): boolean {
    return this.layers.some((layer) => layer.hasEnded === true);
  }

  async open(context: TranslatorSessionContext): Promise<TranslatorOutput> {
    const outputs = await Promise.all(
      this.layers.map((layer) =>
        layer.open({
          ...context,
          negotiation: negotiateLayer(layer, context.catalog),
        }),
      ),
    );
    return mergeTranslatorOutputs(outputs);
  }

  async onStream(event: TranslatorStreamEvent): Promise<TranslatorOutput> {
    const outputs = await Promise.all(this.layers.map((layer) => layer.onStream(event)));
    return mergeTranslatorOutputs(outputs);
  }

  async onClient(line: string): Promise<TranslatorOutput> {
    const outputs = await Promise.all(this.layers.map((layer) => layer.onClient(line)));
    return mergeTranslatorOutputs(outputs);
  }

  /** The first layer that can tell the client does. Two answers to one message would be one too many. */
  onRefused(refusal: ClientRefusal): TranslatorOutput {
    const layer = this.layers.find((entry) => entry.onRefused !== undefined);
    return layer?.onRefused?.(refusal) ?? emptyTranslatorOutput();
  }

  async onReplacement(notice: ReplacementNotice): Promise<TranslatorOutput> {
    const outputs = await Promise.all(
      this.layers.map((layer) =>
        layer.onReplacement({
          ...notice,
          negotiation: negotiateLayer(layer, notice.catalog),
        }),
      ),
    );
    return mergeTranslatorOutputs(outputs);
  }

  async close(): Promise<TranslatorOutput> {
    const outputs = await Promise.all(this.layers.map((layer) => layer.close()));
    return mergeTranslatorOutputs(outputs);
  }
}

function stackTranslators(
  base: PipeTranslator,
  addons: readonly PipeTranslator[],
  options?: { readonly name?: string },
): PipeTranslator {
  return new StackedTranslator([base, ...addons], options?.name);
}

export { stackTranslators };
