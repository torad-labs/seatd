import type { ActionReceipt, PipeAction } from "./pipe-actions.types.ts";
import type { AdapterCatalog, AdapterFact, Fields, InterfaceName } from "./pipe-interfaces.types.ts";
import type {
  PipeActionFrameBody,
  PipeProcessFrameBody,
  PipeStreamV2Descriptor,
} from "./pipe-stream.types.ts";

interface TranslatorRequirements {
  readonly translator: string;
  readonly requiredInterfaces: readonly InterfaceName[];
  readonly optionalInterfaces: readonly InterfaceName[];
  readonly requiredActions: readonly string[];
  readonly optionalActions: readonly string[];
}

interface CapabilitySet {
  readonly interfaces: readonly InterfaceName[];
  readonly actions: readonly string[];
}

type NegotiationResult =
  | {
      readonly ok: true;
      readonly translator: string;
      readonly adapter: string;
      readonly revision: string;
      readonly available: CapabilitySet;
      readonly unavailable: CapabilitySet;
    }
  | {
      readonly ok: false;
      readonly translator: string;
      readonly adapter: string;
      readonly revision: string;
      readonly missing: CapabilitySet;
      readonly reason: string;
    };

interface TranslatorEventEnvelope {
  readonly child: number;
  readonly seq: number;
  readonly at: number;
}

type TranslatorOutputBody = {
  readonly kind: "output";
  readonly descriptor: PipeStreamV2Descriptor;
  readonly isPartial?: boolean;
} & (
  | { readonly text: string; readonly base64?: undefined }
  | { readonly base64: string; readonly text?: undefined }
);

type TranslatorStreamEvent = TranslatorEventEnvelope &
  (
    | TranslatorOutputBody
    | PipeProcessFrameBody
    | PipeActionFrameBody
    | { readonly kind: "fact"; readonly fact: AdapterFact }
    | { readonly kind: "outcome"; readonly receipt: ActionReceipt }
    | { readonly kind: "catalog"; readonly catalog: AdapterCatalog }
    | { readonly kind: "gap"; readonly reason: string; readonly detail?: string }
    | { readonly kind: "closed"; readonly isComplete: boolean }
  );

interface TranslatorAction {
  readonly id: string;
  readonly actor: string;
  readonly generation: number;
  readonly name: string;
  readonly payload: Fields;
  readonly pipeAction: PipeAction;
}

interface TranslatorOutput {
  readonly frames: readonly string[];
  readonly actions: readonly TranslatorAction[];
  readonly rawInput?: readonly string[];
  readonly rawBytes?: readonly Uint8Array[];
}

export type {
  CapabilitySet,
  NegotiationResult,
  TranslatorAction,
  TranslatorOutput,
  TranslatorRequirements,
  TranslatorStreamEvent,
};
