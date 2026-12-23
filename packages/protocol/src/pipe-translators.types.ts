import type { ActionReceipt, PipeAction } from "./pipe-actions.types.ts";
import type { AdapterCatalog, AdapterFact, Fields, InterfaceName } from "./pipe-interfaces.types.ts";
import type { PipeActionFrameBody, PipeProcessFrameBody } from "./pipe-stream-v2.types.ts";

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

type OutputDescriptor = "stdout" | "stderr";

type TranslatorOutputEvent =
  | {
      readonly kind: "output";
      readonly child: number;
      readonly seq: number;
      readonly at: number;
      readonly descriptor: OutputDescriptor;
      readonly text: string;
      readonly base64?: undefined;
      readonly isPartial?: boolean;
    }
  | {
      readonly kind: "output";
      readonly child: number;
      readonly seq: number;
      readonly at: number;
      readonly descriptor: OutputDescriptor;
      readonly base64: string;
      readonly text?: undefined;
      readonly isPartial?: boolean;
    };

type TranslatorStreamEvent =
  | TranslatorOutputEvent
  | ({ readonly child: number; readonly seq: number; readonly at: number } & PipeProcessFrameBody)
  | ({ readonly child: number; readonly seq: number; readonly at: number } & PipeActionFrameBody)
  | {
      readonly kind: "fact";
      readonly child: number;
      readonly seq: number;
      readonly at: number;
      readonly fact: AdapterFact;
    }
  | {
      readonly kind: "outcome";
      readonly child: number;
      readonly seq: number;
      readonly at: number;
      readonly receipt: ActionReceipt;
    }
  | {
      readonly kind: "catalog";
      readonly child: number;
      readonly seq: number;
      readonly at: number;
      readonly catalog: AdapterCatalog;
    }
  | {
      readonly kind: "gap";
      readonly child: number;
      readonly seq: number;
      readonly at: number;
      readonly reason: string;
      readonly detail?: string;
    }
  | {
      readonly kind: "closed";
      readonly child: number;
      readonly seq: number;
      readonly at: number;
      readonly isComplete: boolean;
    };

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
  OutputDescriptor,
  TranslatorAction,
  TranslatorOutput,
  TranslatorRequirements,
  TranslatorStreamEvent,
};
