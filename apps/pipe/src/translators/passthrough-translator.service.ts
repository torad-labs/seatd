import type {
  TranslatorOutput,
  TranslatorRequirements,
  TranslatorStreamEvent,
} from "@seatd/protocol/pipe-translators.types";
import type { PipeTranslator, ReplacementNotice, TranslatorSessionContext } from "./pipe-translator.port.ts";
import { emptyTranslatorOutput } from "./translator-wire.policy.ts";

const PASSTHROUGH_REQUIREMENTS: TranslatorRequirements = {
  translator: "passthrough",
  requiredInterfaces: [],
  optionalInterfaces: [],
  requiredActions: [],
  optionalActions: [],
};

interface PassthroughTranslatorOptions {
  onControlLine?(line: string, context: TranslatorSessionContext): TranslatorOutput | undefined;
}

/** What the program wrote on its standard output, as it wrote it. */
function relayedOutput(event: TranslatorStreamEvent): TranslatorOutput {
  if (event.kind === "output" && event.descriptor === "stdout") {
    if (event.text !== undefined) {
      return { frames: [event.text], actions: [] };
    }
    return { frames: [], actions: [], rawBytes: [Uint8Array.fromBase64(event.base64)] };
  }
  return emptyTranslatorOutput();
}

class PassthroughTranslatorState implements PipeTranslator {
  readonly name = "passthrough";
  readonly requirements = PASSTHROUGH_REQUIREMENTS;
  readonly options: PassthroughTranslatorOptions;
  context: TranslatorSessionContext | undefined;

  constructor(options: PassthroughTranslatorOptions = {}) {
    this.options = options;
  }

  open(context: TranslatorSessionContext): TranslatorOutput {
    this.context = context;
    return emptyTranslatorOutput();
  }

  readonly onStream = relayedOutput;

  onClient(line: string): TranslatorOutput {
    if (this.context !== undefined && this.options.onControlLine !== undefined) {
      const intercepted = this.options.onControlLine(line, this.context);
      if (intercepted !== undefined) {
        return intercepted;
      }
    }
    return { frames: [], actions: [], rawInput: [line] };
  }

  onReplacement(notice: ReplacementNotice): TranslatorOutput {
    if (this.context !== undefined) {
      this.context = { ...this.context, ...notice };
    }
    return emptyTranslatorOutput();
  }

  close(): TranslatorOutput {
    this.context = undefined;
    return emptyTranslatorOutput();
  }
}

function passthroughTranslator(options?: PassthroughTranslatorOptions): PipeTranslator {
  return new PassthroughTranslatorState(options);
}

export { passthroughTranslator };
